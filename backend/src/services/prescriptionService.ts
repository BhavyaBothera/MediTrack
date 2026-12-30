import crypto from 'crypto';
import path from 'path';
import { supabaseAdmin } from '../config/supabase';
import { Prescription } from '../types';

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

function matchesMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 4) return false;
  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mimeType === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export class PrescriptionService {
  /**
   * Validates uploaded bytes, stores document in the private `prescriptions` bucket
   * under an immutable UUID path scoped to `patientId`, and persists metadata.
   * Never swallows storage upload errors and never fabricates OCR medication suggestions.
   */
  async createPrescription(
    patientId: string,
    file: Express.Multer.File,
    metadata: {
      doctorName?: string;
      prescriptionDate?: string;
      validUntil?: string;
      diagnosis?: string;
      notes?: string;
    }
  ): Promise<Prescription> {
    const ext = MIME_TO_EXT[file.mimetype];
    if (!ext) {
      const err: any = new Error('Unsupported prescription file format.');
      err.statusCode = 400;
      throw err;
    }

    if (!matchesMagicBytes(file.buffer, file.mimetype)) {
      const err: any = new Error('File content does not match the declared PDF/image file type.');
      err.statusCode = 400;
      throw err;
    }

    const displayName = path.basename(file.originalname || `prescription${ext}`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    const storagePath = `${patientId}/${crypto.randomUUID()}${ext}`;

    // Upload to private Supabase Storage 'prescriptions' bucket (never overwrite)
    const { data: uploadData, error: uploadError } = await supabaseAdmin
      .storage
      .from('prescriptions')
      .upload(storagePath, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (uploadError || !uploadData?.path) {
      console.error('[Prescription] Storage upload failed:', uploadError?.message);
      const err: any = new Error('Failed to store prescription file securely in private storage.');
      err.statusCode = 502;
      throw err;
    }

    // Rule-based suggestion parser runs ONLY on user-provided text; never invents medicines
    const ocrResult = this.parseProvidedNotesForSuggestions(metadata.notes || '');

    const { data: pres, error: presError } = await supabaseAdmin
      .from('prescriptions')
      .insert({
        patient_id: patientId,
        doctor_name: metadata.doctorName?.trim() || null,
        prescription_date: metadata.prescriptionDate || new Date().toISOString().split('T')[0],
        valid_until: metadata.validUntil?.trim() || null,
        diagnosis: metadata.diagnosis?.trim() || null,
        file_url: uploadData.path,
        file_name: displayName,
        file_type: file.mimetype,
        file_size: file.size,
        notes: metadata.notes?.trim() || null,
        ocr_extracted_text: ocrResult.extractedText,
        ocr_data: ocrResult.suggestions,
        status: 'active',
      })
      .select('*')
      .single();

    if (presError || !pres) {
      // Remove orphaned storage object if DB insert fails
      await supabaseAdmin.storage.from('prescriptions').remove([uploadData.path]).catch(() => {});
      throw new Error(`Failed to save prescription record: ${presError?.message || 'Unknown error'}`);
    }

    return pres;
  }

  /**
   * Generates a short-lived signed URL (5 minutes) after verifying path ownership prefix.
   */
  async getSecureViewUrl(filePath: string, expectedPatientId: string): Promise<string> {
    const normalizedPath = String(filePath || '').trim();
    if (!normalizedPath || normalizedPath.includes('..') || !normalizedPath.startsWith(`${expectedPatientId}/`)) {
      const err: any = new Error('Invalid prescription storage path ownership.');
      err.statusCode = 403;
      throw err;
    }

    const { data, error } = await supabaseAdmin
      .storage
      .from('prescriptions')
      .createSignedUrl(normalizedPath, 300);

    if (error || !data?.signedUrl) {
      const err: any = new Error('Unable to generate temporary document view link.');
      err.statusCode = 502;
      throw err;
    }

    return data.signedUrl;
  }

  /**
   * List prescriptions for patient (never returns raw private storage paths).
   */
  async getPrescriptions(patientId: string): Promise<any[]> {
    const { data, error } = await supabaseAdmin
      .from('prescriptions')
      .select(
        'id, patient_id, doctor_id, doctor_name, prescription_date, valid_until, diagnosis, file_name, file_type, file_size, notes, ocr_extracted_text, ocr_data, status, revoked_at, revoked_reason, created_at, updated_at, prescription_revisions (id, revision_number, change_summary, updated_by, created_at)'
      )
      .eq('patient_id', patientId)
      .order('prescription_date', { ascending: false });

    if (error) throw error;
    return data || [];
  }

  /**
   * Safely revokes a prescription (patient-only) and removes its private storage object
   * while preserving the revision history metadata.
   */
  async revokePrescription(prescriptionId: string, patientId: string, reason: string): Promise<any> {
    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from('prescriptions')
      .select('*')
      .eq('id', prescriptionId)
      .eq('patient_id', patientId)
      .maybeSingle();

    if (fetchErr || !existing) {
      const err: any = new Error('Prescription not found');
      err.statusCode = 404;
      throw err;
    }

    const now = new Date().toISOString();
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('prescriptions')
      .update({
        status: 'revoked',
        revoked_at: now,
        revoked_reason: reason || 'Revoked by patient',
      })
      .eq('id', prescriptionId)
      .eq('patient_id', patientId)
      .select('id, patient_id, doctor_name, prescription_date, status, revoked_at, revoked_reason, updated_at')
      .single();

    if (updateErr || !updated) {
      throw new Error(`Failed to revoke prescription: ${updateErr?.message || 'Unknown error'}`);
    }

    if (existing.file_url && existing.file_url.startsWith(`${patientId}/`)) {
      await supabaseAdmin.storage.from('prescriptions').remove([existing.file_url]).catch(err => {
        console.warn('[Prescription] Failed removing revoked storage object:', err?.message);
      });
    }

    await supabaseAdmin.from('prescription_revisions').insert({
      prescription_id: prescriptionId,
      revision_number: 1,
      change_summary: `Revoked: ${reason || 'Revoked by patient'}`,
      previous_file_url: null,
      updated_by: patientId,
    });

    return updated;
  }

  /**
   * Rule-based suggestion parser over explicitly provided text ONLY.
   * Returns empty suggestions when no text is provided — never fabricates medicines.
   * Output is strictly advisory and never creates or modifies medicines automatically.
   */
  private parseProvidedNotesForSuggestions(notes: string): { extractedText: string | null; suggestions: any[] } {
    const trimmed = notes.trim();
    if (!trimmed) {
      return { extractedText: null, suggestions: [] };
    }

    const regex = /(?:Rx:\s*)?([A-Za-z][A-Za-z0-9-]{1,40})\s+(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|units?))\b/gi;
    const suggestions: any[] = [];
    const seen = new Set<string>();
    let match;

    while ((match = regex.exec(trimmed)) !== null && suggestions.length < 20) {
      const name = match[1].trim();
      const dosage = match[2].trim();
      const key = `${name.toLowerCase()}::${dosage.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      suggestions.push({
        name,
        dosage,
        verified: false,
        source: 'user_provided_notes',
      });
    }

    return {
      extractedText: trimmed,
      suggestions,
    };
  }
}

export const prescriptionService = new PrescriptionService();

