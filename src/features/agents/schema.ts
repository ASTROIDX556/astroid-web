import { z } from 'zod';

import {
  AGENT_PERMISSION_SCOPES,
  MAX_BUDGET,
  PROVIDER_MODELS,
  agentEndpointUrlSchema,
  agentModelSchema,
  agentProviderSchema,
  agentProviderTypes,
  maxTokensSchema,
  providerModelOptions,
  requiresEndpoint,
  stellarPublicKeySchema,
  temperatureSchema,
} from '../../lib/validations/agent';

/**
 * Agent form schemas live in `@/lib/validations/agent`. This module re-exports
 * them for the imports that predate that file, plus the aliases the agent
 * configuration form and its tests were first written against.
 *
 * The re-export is relative rather than `@/…` so this module — and the shared
 * rules it pulls in — can be compiled on its own by the `test:agents` script,
 * which runs `tsc` outside the app's `tsconfig` path aliases.
 */
export * from '../../lib/validations/agent';
export {
  AGENT_PROVIDERS as providerOptions,
  AGENT_PROVIDERS as AGENT_PROVIDER_IDS,
} from '../../lib/validations/agent';
/**
 * The configuration form's schema under its original name: `createAgentSchema`
 * is the single source of truth for the form's validation (endpoint, spending
 * limit, transaction cap, timeout), re-exported here so the form and its tests
 * share one set of rules.
 */
export {
  createAgentSchema as agentConfigSchema,
  type CreateAgentInput as AgentConfigFormValues,
} from '../../lib/validations/agent';

/**
 * Endpoint URLs are called directly with inference requests, so only absolute
 * HTTP(S) URLs are accepted. `z.string().url()` alone lets values such as
 * `localhost:11434` through because they parse as an opaque scheme.
 */
export function httpEndpointUrlSchema(
  message = 'Enter a valid URL, e.g. https://api.example.com/v1',
) {
  return z
    .string()
    .trim()
    .url(message)
    .refine(
      (value) => /^https?:\/\//i.test(value),
      'Endpoint must be an http:// or https:// URL.',
    );
}

// ---------------------------------------------------------------------------
// Agent configuration panel (components/AgentConfigPanel)
// ---------------------------------------------------------------------------

/**
 * Validates the configuration panel's form values before they are saved.
 *
 * Kept here rather than inline in the component so the same rules are covered
 * by the unit tests and reused by any other consumer of the panel's payload:
 * the provider is one of the supported ids, the model is non-empty, the
 * temperature stays within 0–2, and max tokens is a positive whole number.
 */
export const agentConfigPanelSchema = z
  .object({
    provider: z.enum(agentProviderTypes, {
      errorMap: () => ({ message: 'Select a supported provider.' }),
    }),
    model: agentModelSchema,
    temperature: temperatureSchema,
    maxTokens: maxTokensSchema,
    systemPrompt: z
      .string({ required_error: 'System prompt is required' })
      .trim()
      .min(1, 'System prompt is required.'),
    systemPromptTemplate: z.string().optional().or(z.literal('')),
  })
  .superRefine((values, ctx) => {
    const catalog = providerModelOptions[values.provider];
    if (catalog.length > 0 && values.model && !catalog.includes(values.model)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['model'],
        message: 'Select a model offered by the chosen provider.',
      });
    }
  });

export type AgentConfigPanelValues = z.infer<typeof agentConfigPanelSchema>;

// ---------------------------------------------------------------------------
// Agent configuration editor (create / edit submission payload)
// ---------------------------------------------------------------------------

/** Pattern for allowed model version and identifier strings. */
export const MODEL_VERSION_PATTERN = /^[a-zA-Z0-9_.\-/:@]+$/;

/** Validates model version strings for agent configurations. */
export const agentModelVersionSchema = z
  .string({ required_error: 'Model version string is required' })
  .trim()
  .min(1, 'Model version string is required')
  .max(120, 'Model version string cannot exceed 120 characters')
  .regex(
    MODEL_VERSION_PATTERN,
    'Model version string contains invalid characters. Use alphanumeric characters, dots, dashes, slashes, or colons.',
  );

/** Reusable strictly positive spending limit schema. */
export const spendingLimitSchema = z
  .number({
    required_error: 'Spending limit is required',
    invalid_type_error: 'Spending limit must be a number',
  })
  .finite('Spending limit must be a finite number')
  .positive('Spending limit must be greater than 0')
  .max(MAX_BUDGET, `Spending limit cannot exceed ${MAX_BUDGET.toLocaleString('en-US')}`);

/**
 * Validates the payload produced by the agent configuration editor before it
 * reaches the API or a state store. Budget and token rules are shared with the
 * other agent forms (see `@/lib/validations/agent`); the editor-specific part is
 * the `allowedScopes` permission list and the provider/model consistency check.
 *
 * `allowedScopes` is the editor's name for the `capabilities` field on the
 * Agent domain model. Strict types are inferred from this schema — there are
 * no loose `any` casts — so callers cannot submit an unknown provider or scope.
 */
export const agentConfigurationEditorSchema = z
  .object({
    provider: agentProviderSchema,
    model: agentModelSchema,
    maxBudget: spendingLimitSchema,
    dailySpendingLimit: z
      .number({
        invalid_type_error: 'Daily spending limit must be a number',
      })
      .finite('Daily spending limit must be a finite number')
      .positive('Daily spending limit must be greater than 0')
      .max(MAX_BUDGET, `Daily spending limit cannot exceed ${MAX_BUDGET.toLocaleString('en-US')}`)
      .optional(),
    allowedScopes: z
      .array(
        z.enum(AGENT_PERMISSION_SCOPES, {
          errorMap: () => ({ message: 'Unsupported permission scope.' }),
        }),
      )
      .min(1, 'Grant at least one allowed scope.')
      .refine((scopes) => new Set(scopes).size === scopes.length, {
        message: 'Allowed scopes must be unique.',
      }),
    tokenAllocation: z
      .number({
        required_error: 'Token allocation is required',
        invalid_type_error: 'Token allocation must be a number',
      })
      .int('Token allocation must be a whole number')
      .positive('Token allocation must be greater than 0')
      .max(10_000_000, 'Token allocation cannot exceed 10,000,000'),
    endpointUrl: agentEndpointUrlSchema,
    /**
     * Stellar public keys (G-addresses) the agent is authorized to sign
     * transactions with. Optional, but every entry must be a well-formed
     * address and the list must not contain duplicates.
     */
    signingKeys: z
      .array(stellarPublicKeySchema)
      .max(10, 'An agent can have at most 10 authorized signing keys.')
      .refine((keys) => new Set(keys).size === keys.length, {
        message: 'Signing keys must be unique.',
      })
      .optional(),
  })
  .superRefine((values, ctx) => {
    requireEditorEndpoint(values, ctx);

    const catalog = PROVIDER_MODELS[values.provider];
    if (values.provider !== 'Custom' && catalog.length > 0 && !catalog.includes(values.model)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['model'],
        message: `Select a model offered by ${values.provider}.`,
      });
    }

    if (values.model && !MODEL_VERSION_PATTERN.test(values.model.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['model'],
        message: 'Model version string contains invalid characters.',
      });
    }

    if (
      typeof values.dailySpendingLimit === 'number' &&
      typeof values.maxBudget === 'number' &&
      values.dailySpendingLimit > values.maxBudget
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dailySpendingLimit'],
        message: 'Daily spending limit cannot exceed the max budget.',
      });
    }
  });

/** Inferred editor payload: no `any`, no hand-written duplicate of the form type. */
export type AgentConfigurationEditorInput = z.infer<typeof agentConfigurationEditorSchema>;

/** `Custom` models are free-form but still need a reachable endpoint. */
function requireEditorEndpoint(
  values: { provider?: AgentConfigurationEditorInput['provider']; endpointUrl?: string },
  ctx: z.RefinementCtx,
): void {
  if (!values.provider || !requiresEndpoint(values.provider) || values.endpointUrl) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['endpointUrl'],
    message: 'A valid API endpoint URL is required for this provider.',
  });
}
