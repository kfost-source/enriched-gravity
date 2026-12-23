# SPDX-License-Identifier: AGPL-3.0-or-later
class StringIO:
    def __init__(self, text=""):
        self.text = text

    def write(self, text):
        self.text += text
        return len(text)

    def getvalue(self):
        return self.text
