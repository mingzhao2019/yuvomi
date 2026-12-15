import { op, jsonBody, idParam, stringPathParam, withCaseReasons } from '../helpers.js';

const CASE_REASONS = {
  '/api/v1/caldav-server/audit': {
    get: '`caldav_audit_query_invalid` identifies invalid audit pagination parameters',
  },
  '/api/v1/caldav-server/collections/{href}/access': {
    get: '`caldav_collection_not_found`, `caldav_invalid_collection_component`, `caldav_collection_protected`, and `caldav_collection_read_only` identify access-list lookup refusals',
    put: '`caldav_collection_access_invalid`, `caldav_collection_owner_grant`, `caldav_collection_member_invalid`, `caldav_collection_not_found`, `caldav_invalid_collection_component`, `caldav_collection_protected`, and `caldav_collection_read_only` identify access-list validation and ownership refusals',
  },
  '/api/v1/caldav-server/collections/{href}': {
    patch: '`caldav_collection_meta_empty` when no supported metadata field is supplied; `caldav_display_name_invalid`, `caldav_calendar_color_invalid`, `caldav_invalid_collection_component`, `caldav_collection_color_unsupported`, `caldav_collection_not_found`, and `caldav_collection_read_only` identify the other collection refusals',
    delete: '`caldav_invalid_collection_href`, `caldav_invalid_collection_component`, `caldav_collection_not_found`, `caldav_collection_protected`, and `caldav_collection_read_only` identify collection validation, protected-default, and ownership refusals',
  },
  '/api/v1/caldav-server/settings': {
    patch: '`caldav_enabled_invalid` when `enabled` is not a boolean',
  },
  '/api/v1/caldav-server/credentials/{id}': {
    delete: '`caldav_credential_not_found` when the credential is missing or belongs to another account',
  },
};

export function caldavServerPaths() {
  return withCaseReasons('caldav-server', CASE_REASONS, {
    '/api/v1/caldav-server/collections': {
      get: op({
        summary: 'List native CalDAV collections',
        tag: 'CalDAV Server',
        description: 'Lists native Radicale VEVENT, VTODO and VCARD collections visible through collection ACLs. New servers have no collections. Application calendars, tasks and contacts are never exported implicitly. Shared collection paths include their user-N owner prefix. The response exposes display metadata, ownership and object counts, not object bodies or credentials.',
      }),
    },
    '/api/v1/caldav-server/audit': {
      get: op({
        summary: 'List native CalDAV administration audit entries',
        tag: 'CalDAV Server',
        admin: true,
        params: [
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          { name: 'before_id', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
        ],
        description: 'Returns metadata-only audit entries for management display changes, member access replacement and deletion. Native DAV request logging remains with Radicale. It never returns passwords, Authorization headers, raw ICS, vCards or object contents. Use before_id for older pages.',
        responses: {
          200: { description: 'Native CalDAV administration audit entries' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/collections/{href}/access': {
      get: op({
        summary: 'Get native CalDAV collection access',
        tag: 'CalDAV Server',
        params: [stringPathParam('href', 'Client-facing collection path segment.')],
        description: 'Returns explicit member grants for an independent server collection. Only the owner or an administrator can manage this list. There are no implicit default collections or application row permissions.',
        responses: {
          200: { description: 'Collection access grants' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { description: 'CalDAV collection not found' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
      put: op({
        summary: 'Replace native CalDAV collection access',
        tag: 'CalDAV Server',
        params: [stringPathParam('href', 'Client-facing collection path segment.')],
        stateChanging: true,
        requestBody: jsonBody(null, 'Body: { grants: [{ user_id: number, access: "read"|"write" }], component?: "VEVENT"|"VTODO"|"VCARD" }. Replaces the complete explicit grant list; only active household members may be listed. Grants apply to this native server collection, not to application rows.'),
        responses: {
          200: { description: 'Collection access grants replaced' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { description: 'CalDAV collection not found' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/collections/{href}': {
      patch: op({
        summary: 'Update a native CalDAV collection display',
        tag: 'CalDAV Server',
        params: [stringPathParam('href', 'Client-facing collection path segment.')],
        stateChanging: true,
        requestBody: jsonBody(null, 'Body: { display_name?: string, color?: string, component?: "VEVENT"|"VTODO"|"VCARD" }. At least one of display_name or color is required; color applies to VEVENT collections.'),
        responses: {
          200: { description: 'Updated collection metadata' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { description: 'CalDAV collection not found' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
      delete: op({
        summary: 'Delete a native CalDAV collection',
        tag: 'CalDAV Server',
        params: [stringPathParam('href', 'Client-facing collection path segment.')],
        stateChanging: true,
        requestBody: { ...jsonBody(null, 'Optional body: { component?: "VEVENT"|"VTODO" } to guard against a stale collection inventory.'), required: false },
        responses: {
          200: { description: 'Collection deleted' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { description: 'CalDAV collection not found' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/settings': {
      get: op({
        summary: 'Get native CalDAV server settings',
        tag: 'CalDAV Server',
        admin: true,
        description: 'Returns whether the embedded, opt-in CalDAV/VTODO server is enabled and whether its Radicale worker is ready. The administrator can change the persisted setting from the web interface; changes take effect immediately.',
      }),
      patch: op({
        summary: 'Enable or disable the native CalDAV server',
        tag: 'CalDAV Server',
        admin: true,
        stateChanging: true,
        requestBody: jsonBody(null, 'Body: { enabled: boolean }. Persists the setting and starts or stops the embedded service immediately, without restarting Yuvomi. A startup failure restores the previous setting and returns an error.'),
        responses: {
          200: { description: 'CalDAV server setting updated' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/credentials': {
      get: op({
        summary: 'List native CalDAV app-password metadata',
        tag: 'CalDAV Server',
        description: 'Legacy compatibility: lists dedicated CalDAV app-password metadata. New clients use the existing Yuvomi account username and sign-in password by default. Administrators can list all household credentials. Passwords are never returned by this operation.',
      }),
      post: op({
        summary: 'Create a native CalDAV app password',
        tag: 'CalDAV Server',
        stateChanging: true,
        requestBody: { ...jsonBody(null, 'Legacy compatibility. New clients use their existing Yuvomi account credentials instead. Optional body: { name: string }. Generated credentials are returned once.'), required: false },
        responses: {
          201: { description: 'CalDAV app password created' },
          401: { $ref: '#/components/responses/Unauthorized' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/credentials/{id}': {
      delete: op({
        summary: 'Revoke a native CalDAV app password',
        tag: 'CalDAV Server',
        stateChanging: true,
        params: [idParam()],
        responses: {
          204: { description: 'CalDAV app password revoked' },
          401: { $ref: '#/components/responses/Unauthorized' },
          404: { description: 'CalDAV credential not found' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
  });
}
