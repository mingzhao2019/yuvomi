"""Radicale storage bridge backed by the Yuvomi Node process.

Radicale remains responsible for WebDAV, CalDAV reports, recurrence filters,
sync-token protocol, and client-facing status codes.  This module deliberately
does not open SQLite: the Node process is the sole database owner and applies
Yuvomi's visibility and write rules.
"""

from contextlib import contextmanager
from contextvars import ContextVar
import json
import os
from threading import RLock
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from radicale import item as radicale_item
from radicale import pathutils
from radicale.storage import BaseCollection, BaseStorage


class AdapterError(ValueError):
    pass


_ACTIVE_PRINCIPAL = ContextVar("yuvomi_caldav_principal", default="")
_ACTIVE_PROFILE = ContextVar("yuvomi_caldav_client_profile", default="")
_ACTIVE_PROFILE_VERSION = ContextVar("yuvomi_caldav_client_profile_version", default="")
_ACTIVE_IF_MATCH = ContextVar("yuvomi_caldav_if_match", default="")
_ACTIVE_IF_NONE_MATCH = ContextVar("yuvomi_caldav_if_none_match", default="")
_ACTIVE_REQUEST_ID = ContextVar("yuvomi_caldav_request_id", default="")
_STORAGE_LOCK = RLock()


def _endpoint():
    return os.environ.get("YUVOMI_CALDAV_INTERNAL_URL", "http://127.0.0.1:39001/__internal/caldav")


def _principal():
    return os.environ.get("YUVOMI_CALDAV_PRINCIPAL", "") or _ACTIVE_PRINCIPAL.get()


def _profile():
    return _ACTIVE_PROFILE.get() or os.environ.get("YUVOMI_CALDAV_CLIENT_PROFILE", "generic")


def _profile_version():
    return _ACTIVE_PROFILE_VERSION.get() or os.environ.get("YUVOMI_CALDAV_CLIENT_PROFILE_VERSION", "1")


def set_client_profile(profile, version="1", *, if_match="", if_none_match="", request_id=""):
    """Set the untrusted per-request profile captured by the auth plugin."""
    _ACTIVE_PROFILE.set(str(profile or "generic")[:40])
    _ACTIVE_PROFILE_VERSION.set(str(version or "1")[:20])
    _ACTIVE_IF_MATCH.set(str(if_match or "")[:4096])
    _ACTIVE_IF_NONE_MATCH.set(str(if_none_match or "")[:4096])
    _ACTIVE_REQUEST_ID.set(str(request_id or "")[:64])


def _principal_from_path(path):
    # `Collection.path` is already Radicale's stripped form, while
    # `Storage.discover` receives the sanitized slash-delimited form.  This
    # helper deliberately accepts both; calling pathutils.strip_path() on the
    # former triggers its assertion by design.
    stripped = str(path or '').strip('/')
    return stripped.split("/", 1)[0] if stripped else _principal()


def _request(method, path, params=None, body=None, content_type=None,
             extra_headers=None, principal=None):
    query = urlencode(params or {})
    url = _endpoint().rstrip("/") + "/" + path.lstrip("/")
    if query:
        url += "?" + query
    headers = {
        "X-Yuvomi-Caldav-Internal": os.environ.get("YUVOMI_CALDAV_INTERNAL_SECRET", ""),
        "X-Yuvomi-Principal": principal or _principal(),
        "X-Yuvomi-Client-Profile": _profile(),
        "X-Yuvomi-Client-Profile-Version": _profile_version(),
        "X-Yuvomi-Request-Id": _ACTIVE_REQUEST_ID.get(),
    }
    if extra_headers:
        headers.update(extra_headers)
    data = body
    if isinstance(body, dict):
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif content_type:
        headers["Content-Type"] = content_type
    request = Request(url, data=data, headers=headers, method=method)
    try:
        with urlopen(request, timeout=30) as response:
            payload = response.read()
            return json.loads(payload.decode("utf-8")) if payload else {}
    except HTTPError as error:
        try:
            payload = json.loads(error.read().decode("utf-8"))
            message = payload.get("error") or payload.get("message") or error.reason
        except Exception:
            message = error.reason
        raise AdapterError(str(message)) from error
    except URLError as error:
        raise AdapterError("Yuvomi CalDAV storage is unavailable") from error


def _item(collection_path, data, collection=None):
    return radicale_item.Item(
        # BaseCollection.path is already Radicale's stripped form.  The
        # object response also carries a slash-delimited path; both forms are
        # safe because the Node store emits only validated principal/collection
        # segments, so normalize without re-running strip_path's assertion.
        collection_path=str(collection_path or "").strip("/"),
        collection=collection,
        href=data.get("href"),
        text=data.get("raw_ics") or "",
        etag=data.get("etag"),
        last_modified=data.get("last_modified"),
        uid=data.get("uid"),
    )


class Collection(BaseCollection):
    def __init__(self, storage, path, data):
        self.storage = storage
        self._path = pathutils.strip_path(path)
        self.data = data
        self._principal_name = _principal_from_path(self._path)

    @property
    def path(self):
        return self._path

    @property
    def last_modified(self):
        return self.data.get("last_modified") or "Thu, 01 Jan 1970 00:00:00 GMT"

    def _key(self):
        return self.data.get("key")

    def get_meta(self, key=None):
        props = {
            "tag": self.data.get("tag"),
            "D:displayname": self.data.get("displayName"),
            "C:calendar-description": self.data.get("description"),
            "C:calendar-timezone": self.data.get("calendarTimezone"),
            "C:supported-calendar-component-set": self.data.get("component"),
            "ICAL:calendar-color": self.data.get("color"),
        }
        props = {name: value for name, value in props.items() if value is not None}
        return props.get(key) if key is not None else props

    def set_meta(self, props):
        _request("POST", "meta", {"collection": self._key()}, dict(props), principal=self._principal_name)
        self.data = _request("GET", "collection", {"collection": self._key()}, principal=self._principal_name)

    def get_all(self):
        payload = _request("GET", "objects", {"collection": self._key()}, principal=self._principal_name)
        for entry in payload.get("objects", []):
            yield _item(self.path, entry, self)

    def get_multi(self, hrefs):
        by_href = {item.href: item for item in self.get_all()}
        for href in hrefs:
            yield href, by_href.get(href)

    def upload(self, href, item):
        old = next((current for current in self.get_all() if current.href == href), None)
        # Carry the client's preconditions through to the final SQLite write.
        # Replacing them with a freshly fetched ETag would allow an intervening
        # edit in the web UI to be silently overwritten.
        conditions = {}
        if _ACTIVE_IF_MATCH.get():
            conditions["X-Yuvomi-If-Match"] = _ACTIVE_IF_MATCH.get()
        elif old:
            conditions["X-Yuvomi-If-Match"] = old.etag
        if _ACTIVE_IF_NONE_MATCH.get():
            conditions["X-Yuvomi-If-None-Match"] = _ACTIVE_IF_NONE_MATCH.get()
        elif old is None:
            conditions["X-Yuvomi-If-None-Match"] = "*"
        payload = _request(
            "PUT",
            "object",
            {"collection": self._key(), "href": href},
            item.serialize().encode("utf-8"),
            "text/calendar; charset=utf-8",
            conditions,
            principal=self._principal_name,
        )
        return _item(self.path, payload["object"], self), old

    def delete(self, href=None):
        if href is None:
            _request("DELETE", "collection", {"collection": self._key()}, principal=self._principal_name)
            return
        conditions = {"X-Yuvomi-If-Match": _ACTIVE_IF_MATCH.get()} if _ACTIVE_IF_MATCH.get() else None
        _request("DELETE", "object", {"collection": self._key(), "href": href},
                 extra_headers=conditions, principal=self._principal_name)

    def sync(self, old_token=""):
        payload = _request(
            "GET", "sync", {"collection": self._key(), "token": old_token or ""}, principal=self._principal_name
        )
        return (
            "http://radicale.org/ns/sync/" + str(payload.get("token", "0")),
            iter(payload.get("hrefs", [])),
        )


class Storage(BaseStorage):
    _is_collision_free = False
    _supports_unicode = True
    _supports_trailing_whitespace = True
    _supports_problematic_chars = False

    def __init__(self, configuration):
        super().__init__(configuration)
        self.principal = _principal()

    def _collection(self, path):
        principal = _principal_from_path(path)
        payload = _request("GET", "discover", {"path": "/" + pathutils.strip_path(path), "depth": "0"}, principal=principal)
        if payload.get("kind") not in ("root", "principal", "collection"):
            raise AdapterError("Unknown CalDAV path")
        return Collection(self, payload.get("path", path), payload)

    def discover(self, path, depth="0", child_context_manager=None, user_groups=set()):
        principal = _principal_from_path(path)
        payload = _request(
            "GET",
            "discover",
            {"path": "/" + pathutils.strip_path(path), "depth": depth},
            principal=principal,
        )
        if payload.get("kind") == "object":
            collection_path = payload.get("collectionPath") or payload.get("collection_path") or path
            collection = self._collection(collection_path)
            yield _item(collection.path, payload["object"], collection)
            return
        if payload.get("kind") == "empty":
            return
        current = Collection(self, payload.get("path", path), payload)
        yield current
        if depth != "0":
            for child in payload.get("children", []):
                yield Collection(self, child.get("path", ""), child)

    def move(self, item, to_collection, to_href):
        source_collection = getattr(item, "collection", None)
        source_key = source_collection._key() if isinstance(source_collection, Collection) else None
        if not source_key:
            source_path = getattr(item, "_collection_path", "")
            principal = _principal_from_path(source_path)
            discovered = _request(
                "GET", "discover", {"path": "/" + str(source_path).strip("/"), "depth": "0"},
                principal=principal,
            )
            source_key = discovered.get("key")
        target_key = to_collection._key() if isinstance(to_collection, Collection) else None
        if not source_key or not target_key:
            raise AdapterError("CalDAV MOVE collection is unavailable")
        payload = _request(
            "POST",
            "move",
            body={
                "source_collection": source_key,
                "source_href": item.href,
                "target_collection": target_key,
                "target_href": to_href,
            },
            extra_headers={"X-Yuvomi-If-Match": item.etag} if item.etag else None,
            principal=_principal_from_path(getattr(item, "_collection_path", "")),
        )
        if not payload.get("object"):
            raise AdapterError("Yuvomi CalDAV MOVE returned no object")

    def create_collection(self, href, items=None, props=None):
        # Radicale has already checked the empty parent and collection tag.
        # The Node adapter owns independent DAV collections, not application
        # calendars or task lists. No default collection is synthesized.
        principal = _principal_from_path(href)
        _request(
            "POST",
            "collection",
            body={
                "path": "/" + pathutils.strip_path(href),
                "props": dict(props or {}),
            },
            principal=principal,
        )

    @contextmanager
    def acquire_lock(self, mode, user="", *args, **kwargs):
        # Radicale checks preconditions and UID uniqueness before calling the
        # adapter. Keep those checks and the mutation in one critical section;
        # SQLite transactions alone do not cover separate HTTP adapter calls.
        with _STORAGE_LOCK:
            token = _ACTIVE_PRINCIPAL.set(str(user or ""))
            try:
                yield
            finally:
                _ACTIVE_PRINCIPAL.reset(token)

    def verify(self):
        _request("GET", "health")
        return True
