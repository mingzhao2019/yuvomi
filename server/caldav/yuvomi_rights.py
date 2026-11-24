"""Radicale rights adapter backed by Yuvomi's collection boundary."""

from radicale.rights import BaseRights

from yuvomi_storage import _request


class Rights(BaseRights):
    """Ask the Node adapter for Radicale's collection permissions."""

    def authorization(self, user, user_groups, path, *args, **kwargs):
        try:
            payload = _request(
                "GET",
                "rights",
                {"path": "/" + str(path or "").strip("/")},
                principal=str(user or ""),
            )
            permissions = payload.get("permissions", "")
            return str(permissions) if isinstance(permissions, str) else ""
        except Exception:
            # A rights backend failure must fail closed. The storage adapter
            # remains the second permission boundary for object operations.
            return ""
