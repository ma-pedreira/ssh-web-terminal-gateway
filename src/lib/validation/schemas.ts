import { z } from 'zod'
import { validateHostAddress } from '#lib/validation/host-address'

/**
 * Host address: IPv4, IPv6 or a name. Validated for real, not just for its
 * character set: "192.168.1.300" and "192.168.1" look right and are useless.
 */
const hostAddress = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(253)
  .superRefine((value, ctx) => {
    const result = validateHostAddress(value)
    if (!result.ok) {
      ctx.addIssue({ code: 'custom', message: result.reason })
    }
  })

export const usernameSchema = z
  .string()
  .trim()
  .min(3, 'At least 3 characters')
  .max(64, 'At most 64 characters')
  .regex(/^[a-z0-9._-]+$/i, 'Only letters, digits, dot, hyphen and underscore')

export const passwordSchema = z
  .string()
  .min(12, 'At least 12 characters')
  .max(1024, 'At most 1024 characters')

export const loginSchema = z.object({
  username: usernameSchema,
  password: z.string().min(1).max(1024),
})

const remoteUserSchema = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(64)
  .regex(/^[A-Za-z0-9._@\-]+$/, 'Invalid remote user')

/**
 * Alias of a Host block. Wildcards and spaces are rejected: the application
 * only ever writes blocks with a single literal pattern.
 */
export const aliasSchema = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(64, 'At most 64 characters')
  .regex(/^[A-Za-z0-9._-]+$/, 'Only letters, digits, dot, hyphen and underscore')

/** File name of a key inside the mounted directory. */
const identityFileSchema = z
  .string()
  .trim()
  .max(255)
  .regex(/^[A-Za-z0-9._/-]*$/, 'Invalid file name')
  .refine((value) => !value.split('/').includes('..'), 'Path not allowed')

export const hostCreateSchema = z.object({
  alias: aliasSchema,
  hostname: hostAddress,
  port: z.coerce.number().int().min(1).max(65535).default(22),
  user: remoteUserSchema,
  identityFile: identityFileSchema.optional(),
})

export const hostUpdateSchema = z.object({
  /** A new alias renames the Host block. */
  alias: aliasSchema.optional(),
  /** Rename even if the stored password cannot follow (the vault is locked). */
  dropPassword: z.boolean().optional(),
  hostname: hostAddress.optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  user: remoteUserSchema.optional(),
  identityFile: identityFileSchema.optional(),
})

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Required').max(1024),
  newPassword: passwordSchema,
})

export const idSchema = z.uuid('Invalid identifier')

// Shown in the interface only, never written to a file. Control, format
// (bidi overrides, zero-width) and line separator characters are refused:
// they could hide or disguise text in the list and the terminal title.
/** One line of free text; empty means "not set". */
function sessionTextSchema(max: number) {
  return z
    .string()
    .trim()
    .max(max, `At most ${max} characters`)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u, 'No line breaks, control or invisible characters')
    .transform((value) => (value.length === 0 ? null : value))
}

export const SESSION_NAME_MAX = 60
export const SESSION_DESCRIPTION_MAX = 200

export const updateSessionSchema = z
  .object({
    name: sessionTextSchema(SESSION_NAME_MAX).nullable().optional(),
    description: sessionTextSchema(SESSION_DESCRIPTION_MAX).nullable().optional(),
    pinned: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined || value.description !== undefined || value.pinned !== undefined,
    'Nothing to change',
  )

/** Path on the remote host. Not trimmed: a name may start or end with spaces. */
export const remotePathSchema = z
  .string()
  .max(4096, 'The path is too long')
  .refine((value) => !value.includes('\0'), 'The path is not valid')

/**
 * Where an uploaded file goes. The name comes from the user's computer and is
 * a single name, never a path: a backslash is one on Windows servers.
 */
export const uploadQuerySchema = z.object({
  path: remotePathSchema.default(''),
  name: z
    .string()
    .min(1, 'The file has no name')
    .refine((value) => new TextEncoder().encode(value).byteLength <= 255, 'The file name is too long')
    .refine(
      (value) => value !== '.' && value !== '..' && !/[/\\\p{Cc}]/u.test(value),
      'The file name is not valid',
    ),
  overwrite: z.enum(['0', '1']).default('0'),
  check: z.enum(['0', '1']).default('0'),
})

export const openSessionSchema = z.object({
  alias: aliasSchema,
  cols: z.coerce.number().int().min(20).max(500).default(80),
  rows: z.coerce.number().int().min(5).max(200).default(24),
  // These travel as far as the handshake. They are only stored when the user
  // ticks "remember" and the encrypted vault is unlocked.
  password: z.string().max(1024).optional(),
  passphrase: z.string().max(1024).optional(),
  remember: z.boolean().optional(),
})

// Messages the browser sends over the terminal WebSocket.
export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input'), data: z.string().max(8192) }),
  z.object({
    type: z.literal('resize'),
    cols: z.number().int().min(20).max(500),
    rows: z.number().int().min(5).max(200),
  }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('close') }),
])

export type LoginInput = z.infer<typeof loginSchema>
export type HostCreateInput = z.infer<typeof hostCreateSchema>
export type HostUpdateInput = z.infer<typeof hostUpdateSchema>
export type ClientMessage = z.infer<typeof clientMessageSchema>
