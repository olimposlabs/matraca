import { useEffect, useRef } from 'react';
import type { ServicePracticeSuggestion } from '../server/client-journey';
import { useVisibleJourneyRead } from './avulso-journey';
import { NextPractice } from './practice-next-action';

const context = {
  human_review: 'DEPOIS DA AVALIAÇÃO HUMANA',
  private_lesson: 'DEPOIS DA AULA',
  development_mentoring: 'DEPOIS DA MENTORIA',
};

export function ServicePracticeReturn({ orderId, refreshRevision }: { orderId: string; refreshRevision: number }) {
  const { data, retry } = useVisibleJourneyRead<{ suggestion: ServicePracticeSuggestion | null }>(
    `/api/me/practice/after-service/${encodeURIComponent(orderId)}`,
  );
  const previous = useRef(refreshRevision);
  useEffect(() => {
    if (previous.current === refreshRevision) return;
    previous.current = refreshRevision;
    retry();
  }, [refreshRevision, retry]);

  const suggestion = data?.suggestion;
  if (!suggestion) return null;
  return <NextPractice action={suggestion.nextAction} context={context[suggestion.serviceType]} />;
}
