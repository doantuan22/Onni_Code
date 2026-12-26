import type { InferResponseType } from 'hono/client';
import { hc } from 'hono/client';
import type { z } from 'zod';
import type {
  agentConfigFileContentSchema,
  agentConfigListingSchema,
} from '@onni/contract';
import type {
  importableSkillSchema,
  skillSchema,
} from '@onni/contract';
import type { AppType } from './app-type.ts';

/**
 * Same guard as `contract-parity.test.ts`, for the workflows / skills /
 * agent-config families. See that file for why every assertion is MUTUAL: one-way
 * assignability passes on genuine drift, in both directions, and did so historically.
 *
 * Compile-time; `npm run typecheck` enforces it.
 */
{
  const client = hc<AppType>('http://127.0.0.1');

  /** `true` only when the two types are assignable BOTH ways. */
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Exact<Schema, Route> = Mutual<Schema, Route>;
  type Assert<T extends true> = T;

  // ---- skills --------------------------------------------------------------------
  type Skills200 = InferResponseType<typeof client.api.v1.skills.$get, 200>;
  type SkillsRefresh200 = InferResponseType<typeof client.api.v1.skills.refresh.$post, 200>;
  type Importable200 = InferResponseType<typeof client.api.v1.skills.importable.$get, 200>;

  // ---- agent config ----------------------------------------------------------------------
  type AgentConfig200 = InferResponseType<(typeof client.api.v1)['agent-config']['$get'], 200>;
  type AgentConfigFile200 = InferResponseType<(typeof client.api.v1)['agent-config'][':id']['$get'], 200>;
  type AgentConfigPut200 = InferResponseType<(typeof client.api.v1)['agent-config'][':id']['$put'], 200>;

  type _Checks = [
    Assert<Exact<z.infer<typeof skillSchema>[], Skills200>>,
    Assert<Exact<z.infer<typeof skillSchema>[], SkillsRefresh200>>,
    Assert<Exact<z.infer<typeof importableSkillSchema>[], Importable200>>,
    Assert<Exact<z.infer<typeof agentConfigListingSchema>, AgentConfig200>>,
    Assert<Exact<z.infer<typeof agentConfigFileContentSchema>, AgentConfigFile200>>,
    Assert<Exact<z.infer<typeof agentConfigFileContentSchema>, AgentConfigPut200>>,
  ];
}
