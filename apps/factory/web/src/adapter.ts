// Factory's adapter for @nrvo/ui. Factory shows no wiki, recordings or documents: the adapter only
// gives the shared primitives wouter links and keeps the rest total.

import type { UiAdapter } from '@nrvo/ui';
import { Link } from 'wouter';

export const factoryUi: UiAdapter = {
  Link: Link as UiAdapter['Link'],
  wikiPageHref: () => '/',
  sessionHref: () => '/',
  sourceCitationHref: () => null,
  kindLabel: (kind) => kind,
};
