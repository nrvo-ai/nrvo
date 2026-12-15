// The web app this Worker serves is Study's own (apps/study/web), built into the Worker's assets
// unchanged: it reads /api/capabilities and hides the areas this server does not run yet.
// biome-ignore lint/style/noRestrictedImports: the Worker serves Study's web app; nothing else crosses
import '../../../apps/study/web/src/main.tsx';
