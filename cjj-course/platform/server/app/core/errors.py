class Fault(Exception):
    def __init__(self, status, code, details=None):
        self.status, self.code, self.details = status, code, details or {}
