from app import parent_watchdog as pw


def test_parent_pid_from_env():
    assert pw.parent_pid_from_env({}) is None
    assert pw.parent_pid_from_env({"MERIDIAN_PARENT_PID": "abc"}) is None
    assert pw.parent_pid_from_env({"MERIDIAN_PARENT_PID": "-5"}) is None
    assert pw.parent_pid_from_env({"MERIDIAN_PARENT_PID": "1"}) is None
    assert pw.parent_pid_from_env({"MERIDIAN_PARENT_PID": "4242"}) == 4242


def test_no_thread_without_env():
    assert pw.start_parent_watchdog({}) is None


def test_parent_gone_decisions():
    assert pw.parent_gone(10, False, alive=lambda p: False) is True
    assert pw.parent_gone(10, False, alive=lambda p: True, getppid=lambda: 1) is False
    assert pw.parent_gone(10, True, alive=lambda p: True, getppid=lambda: 1) is (pw.os.name != "nt")
    assert pw.parent_gone(10, True, alive=lambda p: True, getppid=lambda: 10) is False


def _run(readings):
    it = iter(readings)
    fired = []
    waits = []

    def wait(seconds):
        waits.append(seconds)
        return False

    def gone():
        try:
            return next(it)
        except StopIteration:
            raise AssertionError("polled past scripted readings")

    pw.watch(1, True, lambda: fired.append(1), gone, wait)
    return fired, waits


def test_requires_two_consecutive_gone_readings():
    fired, waits = _run([True, True])
    assert fired == [1] and waits == [pw.POLL_SECONDS] * 2


def test_single_gone_blip_does_not_fire():
    fired, _ = _run([True, False, True, True])
    assert fired == [1]  # only after the second consecutive reading, not the first blip


def test_stop_event_prevents_action():
    fired = []
    assert pw.watch(1, True, lambda: fired.append(1), lambda: True, lambda s: True) is False
    assert fired == []
