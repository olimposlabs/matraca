/** Public entry choices only. Never carry goal text, arbitrary return URLs or secrets. */
export const journeyIntents = {
  prepare_speech: { title: 'Preparar uma fala importante', description: 'Organize o que quer dizer antes de uma reunião, apresentação ou conversa.' },
  build_habit: { title: 'Criar uma rotina de prática', description: 'Comece com uma prática que caiba no seu dia e tenha um objetivo claro.' },
  find_mentor: { title: 'Encontrar ajuda de um mentor', description: 'Defina a ajuda de que precisa e conheça os formatos de acompanhamento.' },
} as const;
export type JourneyIntent = keyof typeof journeyIntents;
export function readJourneyIntent(search: string): JourneyIntent | null {
  const value = new URLSearchParams(search).get('intent');
  return value && Object.hasOwn(journeyIntents, value) ? value as JourneyIntent : null;
}
export function withJourneyIntent(path: string, intent: JourneyIntent | null): string {
  if (!intent) return path;
  const [pathname, search = ''] = path.split('?');
  const params = new URLSearchParams(search);
  params.set('intent', intent);
  return `${pathname}?${params}`;
}
