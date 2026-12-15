# Server-side third-party notices

## Radicale

The optional native CalDAV/CardDAV endpoint embeds Radicale `3.9.2` in the container
as the WebDAV protocol and native filesystem storage engine. Radicale is licensed under the GNU
General Public License, version 3 or later (GPL-3.0-or-later). Its source and
license are available at:

- https://github.com/Kozea/Radicale
- https://www.gnu.org/licenses/gpl-3.0.html

Yuvomi keeps Radicale isolated behind its loopback proxy, with small authentication
and collection-rights integrations in `server/caldav/`. Objects are stored by
Radicale's built-in `multifilesystem` backend, independently of the application
database. The database remains owned by Node; Radicale does not open it directly.
