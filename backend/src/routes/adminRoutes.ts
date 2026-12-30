import { Router } from 'express';
import { adminController } from '../controllers/adminController';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';

const router = Router();

router.use(requireAuth);
router.use(requireRole(['admin']));

router.get('/overview', (req, res) => adminController.getOverview(req, res));
router.get('/users', (req, res) => adminController.listUsers(req, res));
router.patch('/users/:id', (req, res) => adminController.updateUserAccount(req, res));
router.get('/audit-logs', (req, res) => adminController.listAuditLogs(req, res));

export default router;

