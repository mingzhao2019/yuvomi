"""Radicale rights adapter backed by Yuvomi's collection boundary."""

from radicale.rights import BaseRights
import json
import os
from urllib.parse import urlencode
from urllib.request import Request, urlopen


class Rights(BaseRights):
    """Ask the Node adapter for Radicale's collection permissions."""

    def authorization(self, user, user_groups, path, *args, **kwargs):
        try:
            query = urlencode({"path": "/" + str(path or "").strip("/")})
            url = os.environ["YUVOMI_CALDAV_INTERNAL_URL"].rstrip("/") + "/rights?" + query
            request = Request(url, headers={
                "X-Yuvomi-Caldav-Internal": os.environ["YUVOMI_CALDAV_INTERNAL_SECRET"],
                "X-Yuvomi-Principal": str(user or ""),
            })
            with urlopen(request, timeout=10) as response:
                payload = json.load(response)
            permissions = payload.get("permissions", "")
            return str(permissions) if isinstance(permissions, str) else ""
        except Exception:
            # Fail closed when the account/grant service is unavailable.
            return ""
