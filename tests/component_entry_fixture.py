"""Isolated real RuntimeGateway entries; no workspace or provider operation."""
import os
from pathlib import Path
import socket
import sys
import tempfile

ROOT = Path(os.environ.get('COMPONENT_ENTRY_ROOT', Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(ROOT / 'backend'))
import uvicorn
from infinite_canvas.app import create_app
from infinite_canvas.runtime import ApplicationRuntime
from infinite_canvas.workspace_storage import WorkspaceStorageError


class FixtureRecovery:
    def inspect(self, directory, *, intent):
        return {'can_continue': directory == '/fixture/workspace', 'warnings': [], 'intent': intent}

    def inspect_current(self):
        return {'can_continue': False, 'warnings': ['Fixture remains disconnected']}


class FixtureAuthorization:
    def role_for_session(self, token):
        return 'admin' if token == 'component-entry-fixture' else ''


async def unavailable():
    raise WorkspaceStorageError('Isolated recovery fixture')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='component-entry-runtime-') as temporary:
        runtime = ApplicationRuntime(initializer=unavailable, local_state_dir=Path(temporary), version='fixture', home_dir=Path(temporary))
        runtime.install_workspace_move_status_provider(lambda: {
            'operation_id': 'fixture', 'stage': 'waiting_for_generation_tasks',
            'blocking_generation_tasks': 2, 'file_count': 4, 'copied_files': 1,
            'total_bytes': 4096, 'copied_bytes': 1024, 'finished': False,
        })
        app = create_app(runtime, workspace_recovery=FixtureRecovery(), runtime_authorization=FixtureAuthorization())
        sock = socket.socket(); sock.bind(('127.0.0.1', 0)); sock.listen()
        print('http://127.0.0.1:' + str(sock.getsockname()[1]), flush=True)
        uvicorn.Server(uvicorn.Config(app, log_level='error')).run(sockets=[sock])
