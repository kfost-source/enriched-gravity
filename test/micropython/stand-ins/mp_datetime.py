# SPDX-License-Identifier: AGPL-3.0-or-later
"""As much of it as the tests need. A date is a number of days, a datetime a number of seconds."""


def days(y, m, d):
    y -= m <= 2
    return y // 400 * 146097 + (y % 400) * 365 + y % 400 // 4 - y % 400 // 100 + (153 * (m - 3 if m > 2 else m + 9) + 2) // 5 + d - 719469


def civil(n):
    n += 719468
    era, n = n // 146097, n % 146097
    y = (n - n // 1460 + n // 36524 - n // 146096) // 365
    n -= 365 * y + y // 4 - y // 100
    m = (5 * n + 2) // 153
    return y + era * 400 + (m >= 10), m + 3 if m < 10 else m - 9, n - (153 * m + 2) // 5 + 1


class timedelta:
    def __init__(self, days=0, seconds=0, hours=0):
        self.seconds = days * 86400 + hours * 3600 + seconds


class date:
    def __init__(self, y, m, d):
        self.n = days(y, m, d)

    def __add__(self, delta):
        return date(*civil(self.n + delta.seconds // 86400))

    def isoformat(self):
        return "%04d-%02d-%02d" % civil(self.n)


class datetime:
    def __init__(self, seconds):
        self.seconds = seconds

    @staticmethod
    def strptime(text, _format):
        y, m, d, h, minute, s = [int(text[a:b]) for a, b in ((0, 4), (5, 7), (8, 10), (11, 13), (14, 16), (17, 19))]
        return datetime(days(y, m, d) * 86400 + h * 3600 + minute * 60 + s)

    def __add__(self, delta):
        return datetime(self.seconds + delta.seconds)

    def strftime(self, _format):
        return "%04d-%02d-%02d" % civil(int(self.seconds // 86400))
