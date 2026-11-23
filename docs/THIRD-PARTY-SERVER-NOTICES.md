# Server-side third-party notices

## Radicale

The optional native CalDAV endpoint embeds Radicale `3.9.2` in the container
as the WebDAV/CalDAV protocol engine. Radicale is licensed under the GNU
General Public License, version 3 or later (GPL-3.0-or-later). Its source and
license are available at:

- https://github.com/Kozea/Radicale
- https://www.gnu.org/licenses/gpl-3.0.html

Yuvomi keeps Radicale isolated behind its loopback proxy and owns the storage
adapter in `server/caldav/yuvomi_storage.py`. The application database remains
owned by the Node process; Radicale does not open it directly.
