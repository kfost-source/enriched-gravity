# SPDX-License-Identifier: AGPL-3.0-or-later
"""As much of unittest and mock as the tests of the board client use."""
import sys


class Skipped:
    pass


def skipUnless(condition, _reason):
    return lambda test: test if condition else Skipped()


def skipIf(condition, reason):
    return skipUnless(not condition, reason)


def main():
    pass


class Raises:
    def __init__(self, kind, text=None):
        self.kind, self.text = kind, text

    def __enter__(self):
        return self

    def __exit__(self, kind, error, _):
        if kind is None:
            raise AssertionError("nothing was raised")
        if not issubclass(kind, self.kind):
            return False
        if self.text is not None and self.text not in str(error):
            raise AssertionError("%r is not in %r" % (self.text, str(error)))
        self.exception = error
        return True


class SubTest:
    def __init__(self, case, name):
        self.case, self.name = case, name

    def __enter__(self):
        return self

    def __exit__(self, kind, error, _):
        if kind is None or not issubclass(kind, Exception):
            return False
        self.case.failed_parts.append((str(self.name), error))
        return True


def check(holds, words, *values):
    if not holds:
        raise AssertionError(words % tuple(repr(v) for v in values[:-1]) + (": %s" % (values[-1],) if values[-1] is not None else ""))


class TestCase:
    def __init__(self):
        self.cleanups, self.failed_parts = [], []

    def setUp(self):
        pass

    def tearDown(self):
        pass

    def addCleanup(self, function, *args):
        self.cleanups.append((function, args))

    def subTest(self, name="", **_):
        return SubTest(self, name)

    def assertEqual(self, a, b, m=None):
        check(a == b, "%s != %s", a, b, m)

    def assertNotEqual(self, a, b, m=None):
        check(a != b, "%s == %s", a, b, m)

    def assertTrue(self, a, m=None):
        check(a, "%s is not true", a, m)

    def assertFalse(self, a, m=None):
        check(not a, "%s is not false", a, m)

    def assertIs(self, a, b, m=None):
        check(a is b, "%s is not %s", a, b, m)

    def assertIsNone(self, a, m=None):
        check(a is None, "%s is not None", a, m)

    def assertIsNotNone(self, a, m=None):
        check(a is not None, "%s is None", a, m)

    def assertIn(self, a, b, m=None):
        check(a in b, "%s is not in %s", a, b, m)

    def assertNotIn(self, a, b, m=None):
        check(a not in b, "%s is in %s", a, b, m)

    def assertGreater(self, a, b, m=None):
        check(a > b, "%s is not more than %s", a, b, m)

    def assertGreaterEqual(self, a, b, m=None):
        check(a >= b, "%s is less than %s", a, b, m)

    def assertLess(self, a, b, m=None):
        check(a < b, "%s is not less than %s", a, b, m)

    def assertLessEqual(self, a, b, m=None):
        check(a <= b, "%s is more than %s", a, b, m)

    def assertAlmostEqual(self, a, b, m=None, delta=1e-7):
        check(abs(a - b) <= delta, "%s is not near %s", a, b, m)

    def assertRaises(self, kind, function=None, *args):
        if function is None:
            return Raises(kind)
        with Raises(kind):
            function(*args)

    def assertRaisesRegex(self, kind, text):
        """The tests only look for plain words."""
        assert not any(c in text for c in "\\^$*+?|()[]{}"), "a real pattern: " + text
        return Raises(kind, text)


class Result:
    def __init__(self):
        self.count = self.skipped = 0
        self.failed = []

    def run(self, kind):
        for name in sorted(dir(kind)):
            if name[:4] != "test":
                continue
            if isinstance(getattr(kind, name), Skipped):
                self.skipped += 1
                continue
            self.count += 1
            case, errors = kind(), []
            try:
                case.setUp()
                getattr(case, name)()
                case.tearDown()
            except BaseException as e:
                errors.append(("", e))
            for function, args in reversed(case.cleanups):
                try:
                    function(*args)
                except BaseException as e:
                    errors.append(("cleaning up", e))
            errors += case.failed_parts
            for part, error in errors:
                print("FAILED %s.%s %s" % (kind.__name__, name, part))
                sys.print_exception(error, sys.stdout)
            if errors:
                self.failed.append(name)


class Call:
    def __init__(self, args, names):
        self.args, self.names = args, names

    def __eq__(self, other):
        return self.args == other.args and self.names == other.names

    def __repr__(self):
        return "call%r %r" % (self.args, self.names)


class Mock:
    def __init__(self, side_effect=None, wraps=None, return_value=None):
        self.side_effect, self.wraps, self.return_value = side_effect, wraps, return_value
        self.call_args_list = []

    @property
    def call_args(self):
        return self.call_args_list[-1] if self.call_args_list else None

    @property
    def call_count(self):
        return len(self.call_args_list)

    def __call__(self, *args, **names):
        self.call_args_list.append(Call(args, names))
        effect = self.side_effect
        if isinstance(effect, BaseException) or isinstance(effect, type) and issubclass(effect, BaseException):
            raise effect
        if effect:
            return effect(*args, **names)
        return self.wraps(*args, **names) if self.wraps else self.return_value

    def assert_called_once_with(self, *args, **names):
        assert self.call_args_list == [Call(args, names)], "called with %r" % self.call_args_list

    def assert_not_called(self):
        assert not self.call_args_list, "called with %r" % self.call_args_list


class MagicMock(Mock):
    """Around an open file: `with` can be changed, everything else goes to the file."""

    def __init__(self, wraps):
        super().__init__(wraps=wraps)
        self.__enter__, self.__exit__ = Mock(return_value=Mock()), Mock()

    def __getattr__(self, name):
        return getattr(self.wraps, name)


class Patch:
    def __init__(self, target, name, new):
        self.target, self.name, self.new = target, name, new

    def start(self):
        self.old = getattr(self.target, self.name)
        setattr(self.target, self.name, self.new)
        return self.new

    def stop(self):
        setattr(self.target, self.name, self.old)

    def __enter__(self):
        return self.start()

    def __exit__(self, *_):
        self.stop()


class PatchDict(Patch):
    def __init__(self, target, new):
        self.target, self.new = target, new

    def start(self):
        self.old = {k: self.target[k] for k in self.new if k in self.target}
        self.target.update(self.new)

    def stop(self):
        for k in self.new:
            del self.target[k]
        self.target.update(self.old)


class patch:
    @staticmethod
    def object(target, name, *new, **how):
        return Patch(target, name, new[0] if new else Mock(**how))

    dict = PatchDict


class mock:
    Mock, MagicMock, patch = Mock, MagicMock, patch

    @staticmethod
    def call(*args, **names):
        return Call(args, names)
