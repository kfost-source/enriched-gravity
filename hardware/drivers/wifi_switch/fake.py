# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend Shelly plug, on the pretend network. Its timer runs on the pretend clock."""


class Fake:
    def __init__(self, io, settings):
        self.io, self.settings, self.on, self.back_at = io, settings, settings["safe_on"], None
        io.web[settings["address"]] = self.answer

    def now(self):
        if self.back_at is not None and self.io.clock_ms() >= self.back_at:
            self.on, self.back_at = not self.on, None
        return self.on

    def set(self, point, value):
        self.on, self.back_at = value, None

    def get(self, point):
        return self.now()

    def answer(self, method, path, body):
        number = self.settings["number"]
        if path == "/rpc/Shelly.GetStatus":
            status = {"id": number, "output": self.now()}
            if self.back_at is not None:
                status["timer_started_at"] = 1766534400.0
            return {"sys": {"mac": self.settings["device"].upper()}, "switch:%d" % number: status}
        if path == "/rpc/Switch.GetConfig?id=%d" % number:
            return {"id": number, "auto_on": False, "auto_off": False}
        place, _, query = path.partition("?")
        given = dict(p.split("=") for p in query.split("&")) if query else {}
        if place == "/rpc/Switch.Set" and given.get("id") == str(number) and given.get("on") in ("true", "false"):
            was = self.now()
            self.set("on", given["on"] == "true")
            if "toggle_after" in given:
                self.back_at = self.io.clock_ms() + int(given["toggle_after"]) * 1000
            return {"was_on": was}
        return None
