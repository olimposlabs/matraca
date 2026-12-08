export type LoginTip = {
  id: string;
  title: string;
  text: string;
  active: boolean;
  position: number;
};

export const loginTipLimits = { title: 80, text: 240, count: 30 } as const;

const starterTips = [
  { id: 'ideia-principal', title: 'Abra com a ideia principal', text: 'Diga em uma frase o que você quer que o público entenda. Use o restante da fala para mostrar por que isso importa.' },
  { id: 'pausa-antes', title: 'Faça uma pausa', text: 'Antes da frase mais importante, faça uma pausa breve. Dê ao público um instante para se preparar para ouvi-la.' },
  { id: 'exemplo-concreto', title: 'Dê um exemplo concreto', text: 'Se uma ideia parece abstrata, conte uma situação em que ela aparece no dia a dia.' },
  { id: 'frases-curtas', title: 'Use frases curtas', text: 'Dê a cada frase uma ideia. Separe explicações longas em partes que o público consiga acompanhar.' },
  { id: 'ritmo', title: 'Ajuste o ritmo', text: 'Desacelere ao apresentar algo novo. Retome seu ritmo natural nos trechos que o público já conhece.' },
  { id: 'uma-pessoa', title: 'Fale para uma pessoa', text: 'Imagine alguém que precisa entender a sua mensagem. Escolha palavras que você usaria numa conversa com essa pessoa.' },
  { id: 'gestos', title: 'Dê intenção aos gestos', text: 'Use as mãos para marcar uma comparação, um tamanho ou uma sequência. Entre os gestos, deixe-as descansar.' },
  { id: 'ensaio', title: 'Ensaie em voz alta', text: 'Grave trinta segundos de prática e escute uma vez. Escolha um trecho para falar de novo com mais clareza.' },
  { id: 'silencio', title: 'Troque muletas por silêncio', text: 'Quando surgir vontade de dizer “é…” ou “tipo”, respire e continue. Um breve silêncio dá tempo de organizar a próxima frase.' },
  { id: 'proximo-passo', title: 'Termine com um próximo passo', text: 'Encerre dizendo o que você gostaria que o público lembrasse ou fizesse depois de ouvir você.' },
];

export const defaultLoginTips: LoginTip[] = starterTips.map((tip, index) => ({ ...tip, active: true, position: index + 1 }));
