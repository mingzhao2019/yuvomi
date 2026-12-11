"""Radicale auth adapter that preserves Yuvomi's verified client profile."""

from radicale import types
from radicale.auth import http_x_remote_user

from yuvomi_storage import set_client_profile


class Auth(http_x_remote_user.Auth):
    """Use the loopback proxy's principal and capture its routing hint."""

    def get_external_login(self, environ: types.WSGIEnviron):
        set_client_profile(
            environ.get("HTTP_X_YUVOMI_CLIENT_PROFILE", "generic"),
            environ.get("HTTP_X_YUVOMI_CLIENT_PROFILE_VERSION", "1"),
            if_match=environ.get("HTTP_IF_MATCH", ""),
            if_none_match=environ.get("HTTP_IF_NONE_MATCH", ""),
            request_id=environ.get("HTTP_X_YUVOMI_REQUEST_ID", ""),
        )
        return super().get_external_login(environ)
