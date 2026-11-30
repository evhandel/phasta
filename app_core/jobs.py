"""One bounded job queue with cooperative cancellation and persistent status."""
import queue
import threading
import time
import uuid

from .diagnostics import ERRORS


class Cancelled(Exception):
    pass


class Cancellation:
    def __init__(self):
        self.event = threading.Event()

    def check(self):
        if self.event.is_set():
            raise Cancelled('Задание отменено')


class Jobs:
    def __init__(self, library):
        self.library = library
        self.queue = queue.Queue(maxsize=128)
        self.active = {}
        self.lock = threading.RLock()
        self.closing = False
        self.thread = threading.Thread(target=self._run, name='lapscope-jobs', daemon=True)
        self.thread.start()

    def submit(self, kind, operation, *, session_id=None):
        with self.lock:
            if session_id is not None:
                for existing, _ in self.active.values():
                    if existing['kind'] == kind and existing.get('session_id') == session_id:
                        return dict(existing)
            if self.closing or self.queue.full():
                raise ValueError('Очередь заданий заполнена или приложение закрывается')
            job = {'id': uuid.uuid4().hex, 'kind': kind, 'status': 'queued', 'progress': 0,
                   'message': 'В очереди', 'created': time.time(), 'result': None, 'error': None}
            if session_id is not None:
                job['session_id'] = session_id
            cancel = Cancellation()
            self.active[job['id']] = (job, cancel)
            self.library.save_job(job)
            self.queue.put_nowait((job, cancel, operation))
            return dict(job)

    def _run(self):
        while True:
            item = self.queue.get()
            if item is None:
                return
            job, cancel, operation = item
            def update(progress, message, **details):
                job.update(progress=max(0, min(1, progress)), message=message, **details)
                self.library.save_job(job)
            try:
                cancel.check()
                job['status'] = 'running'
                update(0, 'Подготовка')
                result = operation(cancel, update)
                cancel.check()
                job.update(status='completed', progress=1, message='Готово', result=result)
            except Cancelled:
                job.update(status='cancelled', message='Задание отменено')
            except Exception as exc:
                ERRORS.record('job ' + job['kind'], '%s: %s' % (type(exc).__name__, exc), exc)
                job.update(status='failed', message=str(exc), error={'code': 'operation_failed', 'message': str(exc)})
            finally:
                job['finished'] = time.time()
                self.library.save_job(job)
                with self.lock:
                    self.active.pop(job['id'], None)

    def cancel(self, job_id):
        with self.lock:
            item = self.active.get(job_id)
            if item:
                item[1].event.set()
        for job in self.library.jobs():
            if job['id'] == job_id:
                return job
        raise KeyError('Задание не найдено')

    def cancel_kind(self, kind):
        with self.lock:
            for job, cancel in self.active.values():
                if job['kind'] == kind:
                    cancel.event.set()

    def close(self):
        with self.lock:
            self.closing = True
            for _, cancel in self.active.values():
                cancel.event.set()
        self.queue.put(None)
        self.thread.join(timeout=15)
