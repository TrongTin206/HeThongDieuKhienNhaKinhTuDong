const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/greenhouseController');

router.get('/health', ctrl.health);
router.get('/status', ctrl.getStatus);
router.post('/mode', ctrl.setMode);

router.post('/zones', ctrl.addZone);
router.delete('/zones/:id', ctrl.deleteZone);
router.post('/zone-config', ctrl.updateZoneConfig);
router.post('/zones/:id/ack', ctrl.ackFault);
router.post('/control', ctrl.manualZoneControl);

router.get('/zones/:id/schedules', ctrl.getSchedules);
router.post('/zones/:id/schedules', ctrl.addSchedule);
router.post('/schedules/:sid/toggle', ctrl.toggleSchedule);
router.delete('/schedules/:sid', ctrl.deleteSchedule);

router.post('/debug/fault', ctrl.setFaultInjection);

router.get('/telemetry', ctrl.getTelemetry);
router.delete('/telemetry', ctrl.clearTelemetry);
router.get('/telemetry/export', ctrl.exportCSV);
router.get('/logs', ctrl.getLogs);
router.get('/stats', ctrl.getStats);

module.exports = router;
