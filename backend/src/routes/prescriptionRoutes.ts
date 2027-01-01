import { Router } from 'express';
import multer from 'multer';
import { prescriptionController } from '../controllers/prescriptionController';
import { requireAuth } from '../middleware/auth';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PDF, JPEG, PNG, and WebP prescription documents are accepted.'));
    }
  },
});

router.use(requireAuth);

router.post('/upload', upload.single('prescriptionFile'), (req, res) => prescriptionController.upload(req, res));
router.get('/', (req, res) => prescriptionController.list(req, res));
router.put('/:id', (req, res) => prescriptionController.update(req, res));
router.get('/:id/view-url', (req, res) => prescriptionController.getSecureUrl(req, res));
router.post('/:id/revoke', (req, res) => prescriptionController.revoke(req, res));

export default router;

