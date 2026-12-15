"""Trust only the authenticated loopback proxy, not a supplied remote-user header."""

import hmac
import os
from radicale import types
from radicale.auth import http_x_remote_user


class Auth(http_x_remote_user.Auth):
    """Use Radicale's native external-login auth behind a process-secret guard."""

    def get_external_login(self, environ: types.WSGIEnviron):
        expected = os.environ.get("YUVOMI_CALDAV_INTERNAL_SECRET", "")
        supplied = environ.get("HTTP_X_YUVOMI_CALDAV_INTERNAL", "")
        if not expected or not hmac.compare_digest(str(supplied), expected):
            return "", ""
        return super().get_external_login(environ)
