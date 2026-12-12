// Factory's MCP endpoint: the host's, configured with Factory's name, instructions and ops.

import { configureMcp } from '@nrvo/host';
import { factoryOpInputs } from './contract.ts';

export const FACTORY_INSTRUCTIONS = 'Factory is a board service for an agent factory.';

configureMcp({
  name: 'factory',
  title: 'Factory',
  version: '0.1.0',
  instructions: FACTORY_INSTRUCTIONS,
  prompts: [],
  opInputs: factoryOpInputs,
  destructive: /\.(delete|revert|revoke)$/,
});
