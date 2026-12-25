# SPDX-License-Identifier: AGPL-3.0-or-later
"""MQTT messages as drivers see them. The connection is in eg_mqtt.py, a pretend one in eg_fake.py."""
import json


def as_text(value):
    """What is compared with the words in the settings. JSON has true, some programs write True."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return value.lower() if value in ("True", "False") else value
    if isinstance(value, (int, float)):
        return json.dumps(value)
    raise ValueError("the message has no single value there")


def as_number(value):
    """A number, or an error: never a guess."""
    if isinstance(value, str) and value.strip() and all(c in "0123456789+-.eE" for c in value.strip()):
        value = float(value)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value - value != 0:
        raise ValueError("the message has no number there")
    return value


def pick(payload, path):
    """The part of a message that `path` names: "" for all of it, "a.b.0" for something inside JSON."""
    text = payload.decode()
    if not path:
        return text
    value = json.loads(text)
    for part in path.split("."):
        if isinstance(value, list) and part.isdigit() and int(part) < len(value):
            value = value[int(part)]
        elif isinstance(value, dict) and part in value:
            value = value[part]
        else:
            raise ValueError("the message has no \"%s\"" % path)
    return value


def topic_ok(topic, wildcards=False):
    if not isinstance(topic, str) or not 0 < len(topic.encode()) <= 65535 or "\0" in topic or (not wildcards and ("+" in topic or "#" in topic)):
        raise ValueError("%r is not the name of one MQTT topic" % (topic,))
    return topic


def remember(taken, when):
    """Keep only the oldest time in the list `taken`. None: nobody knows when, and that counts as the oldest."""
    taken[:] = [None if when is None or None in taken else min([when] + taken)]


def age_of(sources, now):
    """The time since the oldest value that a driver took from its sources, by their clock. None: nobody knows. That is also
    the answer if it took none, because then it gave something that it had kept. 0 if it has no sources."""
    times = [when for source in sources for when in source.taken]
    return None if None in times or (sources and not times) else max(0, now - min(times, default=now))


class Source:
    """One value on one topic. `where` is TOPIC, or TOPIC#PATH for a value inside JSON."""

    def __init__(self, topics, where):
        self.topics = topics
        self.topic, _, self.path = where.partition("#")
        self.age = 0  # of what get() gave last, in seconds. None: nobody knows
        self.taken = []  # when the messages came that were used since Claimed.begin()
        topics.subscribe(topic_ok(self.topic))

    def count(self):
        """How many messages have come. A number that has changed means a new one."""
        return self.topics.counts.get(self.topic, 0)

    def get(self):
        """(value, seconds since it came, was it an old message that the server had kept)."""
        message = self.topics.last(self.topic)
        if message is None:
            raise OSError("no message on %s yet" % self.topic)
        payload, at, kept = message
        self.age = None if kept else (self.topics.clock_ms() - at) / 1000
        remember(self.taken, None if kept else at)
        return pick(payload, self.path), (self.topics.clock_ms() - at) / 1000, kept

    def text(self):
        return as_text(self.get()[0])


class Reading:
    """A value that counts only while the device says that it is there, or while it is recent.
    `online` is up to two rules, `stale_after` a number of seconds or 0."""

    def __init__(self, topics, where, online, stale_after):
        online = [rule for rule in online if rule]
        if not online and not stale_after:
            raise ValueError("fill in \"online\" or \"stale_after\", or an old reading could pass for a new one")
        self.source, self.stale_after = Source(topics, where), stale_after
        self.checks = [topics.online(rule) for rule in online]

    def get(self):
        for check in self.checks:
            check()
        value, age, kept = self.source.get()
        if kept and not self.checks:
            raise OSError("only an old message so far, and nobody knows how old")
        if self.stale_after and age > self.stale_after:
            raise OSError("no new message for %d seconds" % age)
        return value

    def number(self):
        return as_number(self.get())

    def one_of(self, on, off):
        word = as_text(self.get())
        if word not in (on, off):
            raise ValueError("the message says neither on nor off")
        return word == on


class Topics:
    """What drivers see. `claim` makes sure that no two devices share a command topic."""

    def __init__(self, clock_ms):
        self.clock_ms, self.messages, self.counts, self.before = clock_ms, {}, {}, {}

    def forget(self):
        """The connection is gone: nothing counts until it comes again."""
        self.before.update(self.messages)
        self.messages.clear()

    def deliver(self, topic, payload, kept=False):
        before = self.messages.get(topic) or self.before.get(topic)
        if kept and before and before[0] == payload:
            self.messages[topic] = before  # the same one again: it has not become newer
        else:
            self.messages[topic] = (payload, self.clock_ms(), kept)
        self.counts[topic] = self.counts.get(topic, 0) + 1

    def last(self, topic):
        return self.messages.get(topic)

    def subscribe(self, topic):
        pass

    def source(self, where):
        return Source(self, where)

    def reading(self, where, online, stale_after):
        return Reading(self, where, online, stale_after)

    def online(self, rule):
        """A check from TOPIC#PATH=VALUE. It raises an error unless the topic says that the device is there."""
        where, equals, wanted = rule.rpartition("=")
        if not equals:
            raise ValueError("write it as TOPIC=VALUE or TOPIC#PATH=VALUE: %s" % rule)
        source = Source(self, where)

        def check():
            if source.text() != as_text(wanted):
                raise OSError("%s does not say %s" % (source.topic, wanted))
        return check


class Claimed:
    """The topics for one device."""

    def __init__(self, topics, claim):
        self.online = topics.online
        self._topics, self._claim, self._used = topics, claim, []

    def source(self, where):
        self._used.append(self._topics.source(where))
        return self._used[-1]

    def reading(self, where, online, stale_after):
        reading = self._topics.reading(where, online, stale_after)
        self._used.append(reading.source)
        return reading

    def begin(self):
        for source in self._used:
            source.taken.clear()

    def age(self):
        """Of the oldest value that was used since begin(), in seconds. None: nobody knows. That is also the answer if
        nothing was used, because then the driver gave something that it had kept."""
        age = age_of(self._used, self._topics.clock_ms())
        return None if age is None else age / 1000

    def publish(self, topic, payload):
        self._claim(topic_ok(topic))
        self._topics.publish(topic, payload)
