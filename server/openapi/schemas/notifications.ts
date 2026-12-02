/**
 * Module: OpenAPI component schemas - notifications (strand 4S, S2)
 * Purpose: the request and response schemas of this module, composed into
 *          the document by server/openapi/schemas.js. Moved unchanged from
 *          there; the document order is the order of this object.
 */
import { MAX_KEYS } from '../array-limits.js';

/**
 * A reminder time as the handlers accept it (`datetime()` in
 * server/api/formats.ts reads the same pattern): no `format:
 * date-time`, which needs seconds and a zone the app does not send.
 */
// Create and update of a notification channel share their fields (#2810); the
// update requires none of them. No e-mail `pattern` here: the address check
// stays in server/services/notification-channels.js (CodeQL ReDoS history).
const notificationChannelInputProperties = {
  provider: { type: 'string', enum: ['gotify', 'ntfy', 'webhook', 'message_pusher', 'email'] },
  name: { type: 'string' },
  enabled: { type: 'boolean' },
  scope: { type: 'string', enum: ['household', 'user'], description: 'Optional on create. Members default to user; administrators default to household. Updates preserve the existing scope.' },
  userId: { type: 'integer', description: 'Ignored or rejected when it does not match the authenticated user for personal channels.' },
  config: {
    type: 'object',
    description: 'Provider config. Email uses toAddress. Webhook uses baseUrl and optional payloadTemplate. message_pusher uses baseUrl, username, method, postFormat, messageField, optional messageTemplate, channel, and tokenInQuery. Gotify uses baseUrl and priority; ntfy uses baseUrl, topic, priority, and authType. On update it is merged over the stored config.',
    additionalProperties: true,
  },
  secrets: {
    type: 'object',
    description: 'Write-only provider credentials. Omit fields to keep stored secrets on update.',
    additionalProperties: true,
  },
  clearSecrets: {
    type: 'array',
    maxItems: MAX_KEYS,
    items: { type: 'string' },
    description: 'Explicit secret field names to clear.',
  },
};

export const notificationsSchemas = {
  NotificationChannel: {
    type: 'object',
    description: 'A Gotify, ntfy, generic Webhook, message-pusher, or email notification channel. Household channels are visible to administrators; personal channels are visible only to their owner. Secrets are write-only and never returned.',
    properties: {
      id: { type: 'integer' },
      provider: { type: 'string', enum: ['gotify', 'ntfy', 'webhook', 'message_pusher', 'email'] },
      name: { type: 'string' },
      enabled: { type: 'boolean' },
      scope: { type: 'string', enum: ['household', 'user'], description: 'household sends to every member; user is a personal channel owned by userId.' },
      userId: { type: ['integer', 'null'], description: 'Owner of a personal channel. Null for household channels.' },
      config: { type: 'object', additionalProperties: true, description: 'Provider settings. Email uses toAddress; Webhook supports payloadTemplate; message_pusher supports messageTemplate. Both templates use the documented notification placeholders.' },
      secretSet: { type: 'boolean' },
      lastTestAt: { type: ['string', 'null'], format: 'date-time' },
      lastSuccessAt: { type: ['string', 'null'], format: 'date-time' },
      lastError: { type: ['string', 'null'] },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  NotificationChannelInput: {
    type: 'object',
    description: 'Create or update a notification channel. Members may use scope=user only, and the server assigns the current user as owner. Administrators may create household channels; updates preserve the existing scope and owner.',
    required: ['provider', 'name', 'config'],
    properties: notificationChannelInputProperties,
  },
  NotificationChannelUpdateInput: {
    type: 'object',
    description: 'A partial update: what is left out keeps its stored value. The provider of a channel never changes: a `provider` sent here must be a known one, and it is not read.',
    properties: notificationChannelInputProperties,
  },
  NotificationChannelResponse: {
    type: 'object',
    properties: { data: { $ref: '#/components/schemas/NotificationChannel' } },
  },
  NotificationChannelListResponse: {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { $ref: '#/components/schemas/NotificationChannel' },
      },
    },
  },
};
