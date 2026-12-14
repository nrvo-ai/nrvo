import { DurableObject } from 'cloudflare:workers';

export class TestObject extends DurableObject {}

export default {
  fetch: () => new Response('ok'),
};
