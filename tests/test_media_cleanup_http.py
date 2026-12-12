import asyncio
import importlib
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from infinite_canvas.media_cleanup import AutomaticMediaCleanupStore, WorkspaceMediaCleanup
from tests.runtime_env import configure_test_workspace, unload_main


class MediaCleanupHttpTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.workspace = root / 'workspace'
        state = root / 'state'
        self.environment = patch.dict(os.environ, {
            'INFINITE_CANVAS_STATE_DIR': str(state),
        })
        self.environment.start()
        self.addCleanup(self.environment.stop)
        configure_test_workspace(self.workspace, state)
        unload_main()
        self.main = importlib.import_module('main')
        self.addCleanup(unload_main)
        self.main.AUTH_SYSTEM.create_user(username='cleanup-admin', password='cleanup-password', role='admin')
        self.main.AUTH_SYSTEM.create_user(username='cleanup-designer', password='cleanup-password', role='designer')
        self.main.MEDIA_CLEANUP = WorkspaceMediaCleanup(now=lambda: time.time() + 60)
        self.client = TestClient(self.main.app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.login('cleanup-admin')

    def login(self, name):
        self.assertEqual(200, self.client.post('/api/auth/login', json={
            'username': name, 'password': 'cleanup-password',
        }).status_code)

    def scan(self):
        return self.client.post('/api/workspace-storage-settings/cleanup/scan')

    def test_admin_preview_confirmation_and_no_internal_paths(self):
        media = self.workspace / 'assets/output/orphan.png'
        media.parent.mkdir(parents=True, exist_ok=True)
        media.write_bytes(b'unreferenced')
        scanned = self.scan()
        self.assertEqual(200, scanned.status_code, scanned.text)
        self.assertEqual(1, scanned.json()['file_count'])
        self.assertNotIn('orphan.png', scanned.text)
        self.assertTrue(media.exists())
        cleaned = self.client.post('/api/workspace-storage-settings/cleanup/confirm', json={'scan_id': scanned.json()['scan_id']})
        self.assertEqual(200, cleaned.status_code, cleaned.text)
        self.assertEqual(1, cleaned.json()['file_count'])
        self.assertFalse(media.exists())

    def test_generation_busy_and_invalid_plan_are_localizable(self):
        with patch.object(self.main, 'active_generation_run_count', return_value=1):
            response = self.scan()
        self.assertEqual(409, response.status_code)
        self.assertEqual('media_cleanup_busy', response.json()['detail']['code'])
        response = self.client.post('/api/workspace-storage-settings/cleanup/confirm', json={'scan_id': '0' * 32})
        self.assertEqual('media_cleanup_expired', response.json()['detail']['code'])

    def test_corrupt_references_fail_closed(self):
        (self.workspace / 'data/broken.json').write_text('{broken')
        response = self.scan()
        self.assertEqual(409, response.status_code)
        self.assertEqual('media_cleanup_unreadable', response.json()['detail']['code'])

    def test_only_admin_can_scan_or_confirm(self):
        self.login('cleanup-designer')
        self.assertEqual(403, self.scan().status_code)
        self.assertEqual(403, self.client.post('/api/workspace-storage-settings/cleanup/confirm', json={'scan_id': '0' * 32}).status_code)
        self.assertEqual(403, self.client.post('/api/workspace-storage-settings/cleanup/auto', json={'enabled': True, 'retention_days': 30}).status_code)
        self.client.cookies.clear()
        self.assertEqual(401, self.scan().status_code)
        self.assertEqual(401, self.client.post('/api/workspace-storage-settings/cleanup/auto', json={'enabled': True, 'retention_days': 30}).status_code)

    def test_auto_cleanup_settings_get_post_validation_and_persistence(self):
        initial = self.client.get('/api/workspace-storage-settings')
        self.assertEqual(200, initial.status_code, initial.text)
        auto = initial.json()['auto_cleanup']
        self.assertTrue(auto['enabled'])
        self.assertEqual(30, auto['retention_days'])
        self.assertEqual(24, auto['check_interval_hours'])

        invalid_low = self.client.post('/api/workspace-storage-settings/cleanup/auto', json={'enabled': True, 'retention_days': 0})
        self.assertEqual(422, invalid_low.status_code)
        invalid_high = self.client.post('/api/workspace-storage-settings/cleanup/auto', json={'enabled': True, 'retention_days': 366})
        self.assertEqual(422, invalid_high.status_code)

        updated = self.client.post('/api/workspace-storage-settings/cleanup/auto', json={'enabled': True, 'retention_days': 14})
        self.assertEqual(200, updated.status_code, updated.text)
        self.assertEqual(14, updated.json()['auto_cleanup']['retention_days'])

        reloaded = self.client.get('/api/workspace-storage-settings')
        self.assertEqual(14, reloaded.json()['auto_cleanup']['retention_days'])
        self.assertTrue(reloaded.json()['auto_cleanup']['enabled'])

    def test_automatic_cleanup_tracks_cleans_after_days_and_prunes_on_manual_confirm(self):
        clock = [time.time() + 60]
        self.main.MEDIA_CLEANUP = WorkspaceMediaCleanup(now=lambda: clock[0])
        self.main.AUTO_MEDIA_CLEANUP_STORE = AutomaticMediaCleanupStore(
            self.main.DEVICE_STATE.media_cleanup_automation,
            now=lambda: clock[0],
        )
        self.assertEqual(200, self.client.post('/api/workspace-storage-settings/cleanup/auto', json={
            'enabled': True, 'retention_days': 7,
        }).status_code)

        media = self.workspace / 'assets/output/secret-orphan.png'
        media.parent.mkdir(parents=True, exist_ok=True)
        media.write_bytes(b'unreferenced-bytes')

        # First daily check records unreferenced timestamp without deleting.
        self.assertEqual('ok', asyncio.run(self.main.run_automatic_media_cleanup_once()))
        self.assertTrue(media.exists())
        status = self.client.get('/api/workspace-storage-settings')
        self.assertEqual(200, status.status_code)
        self.assertNotIn('secret-orphan.png', status.text)
        auto = status.json()['auto_cleanup']
        self.assertEqual(1, auto['tracked_count'])
        self.assertEqual(len(b'unreferenced-bytes'), auto['tracked_bytes'])
        self.assertIsNotNone(auto['last_checked_at'])
        self.assertIsNone(auto['last_cleaned_at'])

        # Day 6: still retained.
        clock[0] += 6 * 86400
        self.assertEqual('ok', asyncio.run(self.main.run_automatic_media_cleanup_once()))
        self.assertTrue(media.exists())

        # Day 7: automatically deleted.
        clock[0] += 1 * 86400
        self.assertEqual('ok', asyncio.run(self.main.run_automatic_media_cleanup_once()))
        self.assertFalse(media.exists())
        after = self.client.get('/api/workspace-storage-settings').json()['auto_cleanup']
        self.assertEqual(0, after['tracked_count'])
        self.assertEqual(1, after['last_cleanup']['file_count'])
        self.assertEqual(len(b'unreferenced-bytes'), after['last_cleanup']['total_bytes'])
        self.assertIsNotNone(after['last_cleaned_at'])

        # Manual confirm prunes newly tracked orphan immediately.
        second = self.workspace / 'assets/output/manual-prune.png'
        second.write_bytes(b'prune-me')
        past = self.main.MEDIA_CLEANUP._started - 10
        os.utime(second, (past, past))
        self.assertEqual('ok', asyncio.run(self.main.run_automatic_media_cleanup_once()))
        self.assertEqual(1, self.client.get('/api/workspace-storage-settings').json()['auto_cleanup']['tracked_count'])
        scanned = self.scan()
        confirmed = self.client.post('/api/workspace-storage-settings/cleanup/confirm', json={'scan_id': scanned.json()['scan_id']})
        self.assertEqual(200, confirmed.status_code)
        self.assertEqual(0, confirmed.json()['auto_cleanup']['tracked_count'])


if __name__ == '__main__':
    unittest.main()
