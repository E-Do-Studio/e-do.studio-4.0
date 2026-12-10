// Passages des robots des moteurs de recherche et des assistants IA.
//
// Ce process reçoit toutes les requêtes d'e-do.studio, y compris celles du
// site 5.0 qu'il relaie au Worker, dont les pages statiques sont servies sans
// passer par son code. C'est donc ici qu'on peut voir quelles pages Google,
// Bing, ChatGPT, Claude ou Perplexity lisent vraiment. Chaque passage devient
// un événement `crawler_hit` dans PostHog : nom du robot, chemin, statut. Ni
// IP ni personne : l'événement est anonyme.
//
// Les noms sont ceux que les éditeurs publient. Google-Extended et
// Applebot-Extended n'en font pas partie : ce sont des jetons de robots.txt,
// jamais envoyés comme user agent. L'ordre compte : le premier
// motif qui correspond l'emporte (OAI-SearchBot avant un « bot » générique).

const CRAWLERS = [
  ['Googlebot', /Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google/i],
  ['Bingbot', /bingbot|BingPreview/i],
  ['OAI-SearchBot', /OAI-SearchBot/i],
  ['ChatGPT-User', /ChatGPT-User/i],
  ['GPTBot', /GPTBot/i],
  ['Claude-SearchBot', /Claude-SearchBot/i],
  ['Claude-User', /Claude-User/i],
  ['ClaudeBot', /ClaudeBot|anthropic-ai/i],
  ['Perplexity-User', /Perplexity-User/i],
  ['PerplexityBot', /PerplexityBot/i],
  ['Applebot', /Applebot/i],
  ['MistralAI-User', /MistralAI-User/i],
  ['DuckAssistBot', /DuckAssistBot/i],
  ['Meta-ExternalAgent', /meta-externalagent|meta-externalfetcher/i],
  ['Bytespider', /Bytespider/i],
  ['CCBot', /CCBot/i],
  ['YandexBot', /YandexBot/i],
  ['Qwantbot', /Qwantbot|Qwant/i],
];

/** Nom du robot, ou `null` pour un navigateur ou un robot non suivi. */
export function crawlerName(userAgent) {
  if (!userAgent) return null;
  for (const [name, pattern] of CRAWLERS) {
    if (pattern.test(userAgent)) return name;
  }
  return null;
}

// Les pages et les fichiers que lisent les moteurs (robots.txt, sitemap,
// llms.txt). Les scripts, styles, images et vidéos ne disent rien de plus et
// multiplieraient les événements.
const SKIPPED =
  /^\/(assets|fonts|img|images|video|og)\/|\.(js|css|map|png|jpe?g|webp|avif|gif|svg|ico|mp4|webm|woff2?)$/i;

/** Faut-il compter ce chemin ? */
export function isTrackedPath(pathname) {
  return !SKIPPED.test(pathname);
}
