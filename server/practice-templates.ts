export interface PracticeTemplate {
  key:string; version:number; title:string; situation:string; suggestedObjective:string; suggestedAudience:string;
  instructions:string; recommendedSeconds:number; suggestedScenario:'one_on_one'|'executive'|'audience';
  observableCriteria:{id:string;title:string}[];
}
const criteria={clarity:'Clareza da mensagem',structure:'Estrutura',voice:'Voz e ritmo',presence:'Presença visual'};
type Criterion=keyof typeof criteria;
function template(key:string,title:string,objective:string,audience:string,instructions:string,seconds:number,
  scenario:PracticeTemplate['suggestedScenario'],focus:Criterion[]):PracticeTemplate {
  return {key,version:1,title,situation:title,suggestedObjective:objective,suggestedAudience:audience,instructions,
    recommendedSeconds:seconds,suggestedScenario:scenario,observableCriteria:focus.map(id=>({id,title:criteria[id]}))};
}

/** Suggestions for deliberate practice, independent from evaluation rubrics and course entitlements. */
export const practiceTemplates:readonly PracticeTemplate[]=[
  template('self_introduction','Apresentação pessoal','Apresentar quem sou e o que posso contribuir.','Uma pessoa que ainda não me conhece.',
    'Diga seu nome, conte uma experiência relevante e termine com o motivo desta conversa. Escolha um detalhe concreto.',60,'one_on_one',['clarity','structure']),
  template('meeting','Reunião','Explicar um ponto e propor um próximo passo em uma reunião.','Pessoas que participam da reunião.',
    'Apresente o assunto, um fato que sustenta sua ideia e o próximo passo que deseja combinar.',90,'executive',['clarity','structure']),
  template('interview','Entrevista','Responder uma pergunta com uma experiência concreta.','Uma pessoa entrevistadora.',
    'Escolha uma pergunta comum. Explique a situação, a sua ação e o resultado, sem inventar experiências.',120,'one_on_one',['structure','voice']),
  template('pitch_proposal','Pitch ou proposta','Apresentar uma proposta e o valor que ela oferece.','Pessoas que decidirão sobre uma proposta.',
    'Descreva a necessidade, a proposta e um exemplo do benefício. Termine com um pedido claro.',120,'executive',['clarity','structure']),
  template('sales_objection','Objeção comercial','Responder uma dúvida sobre uma proposta com clareza.','Uma pessoa interessada que trouxe uma objeção.',
    'Reconheça a dúvida, responda com informação verificável e faça uma pergunta para confirmar o entendimento.',90,'one_on_one',['clarity','voice']),
  template('technical_explanation','Explicação técnica','Explicar uma ideia técnica em linguagem acessível.','Pessoas que não dominam o assunto.',
    'Comece pelo motivo de o assunto importar. Use um exemplo e explique termos necessários antes de concluir.',120,'audience',['clarity','structure']),
  template('team_alignment','Alinhamento de equipe','Combinar prioridades, responsabilidades e próximos passos.','Uma equipe de trabalho.',
    'Diga o objetivo comum, as prioridades e quem precisa combinar cada próximo passo. Abra espaço para dúvidas.',120,'executive',['structure','voice']),
  template('difficult_conversation','Conversa difícil','Expressar uma necessidade e abrir espaço para diálogo.','Uma pessoa com quem preciso alinhar uma situação.',
    'Descreva fatos observáveis, explique seu impacto e formule um pedido concreto. Evite presumir intenções da outra pessoa.',120,'one_on_one',['clarity','voice']),
  template('presentation_questions','Apresentação com perguntas','Apresentar uma ideia e responder uma pergunta.','Um público que poderá fazer perguntas.',
    'Apresente uma ideia em três partes. Imagine uma pergunta pertinente, faça uma pausa e responda retomando o ponto principal.',180,'audience',['structure','presence']),
  template('improvisation','Improviso','Organizar uma fala breve sobre um tema conhecido.','Pessoas que ouvirão uma explicação breve.',
    'Escolha um tema simples, pense por alguns segundos e fale usando uma ideia central, um exemplo e um fechamento.',60,'audience',['structure','voice']),
];
export function findPracticeTemplate(key:string,version:number) {
  return practiceTemplates.find(item=>item.key===key&&item.version===version)??null;
}
