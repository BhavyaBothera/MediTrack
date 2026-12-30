import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { doctorController } from '../controllers/doctorController';

const router = Router();

router.use(requireAuth);

router.get('/', (req, res) => doctorController.listDoctors(req, res));
router.get('/:id', (req, res) => doctorController.getDoctor(req, res));
router.post('/', (req, res) => doctorController.createDoctor(req, res));
router.put('/:id', (req, res) => doctorController.updateDoctor(req, res));
router.delete('/:id', (req, res) => doctorController.deleteDoctor(req, res));

export default router;

