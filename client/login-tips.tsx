import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { defaultLoginTips, type LoginTip } from '../server/login-tip-content';
import matracaSymbol from './assets/matraca-symbol.svg';
import { apiJson } from './api';
import './login-tips.css';

function activeTipIndex(tips: LoginTip[], selectedId: string) {
  return Math.max(0, tips.findIndex(tip => tip.id === selectedId));
}

export function LoginGreeting() {
  const hour = new Date().getHours();
  const greeting = hour >= 5 && hour < 12 ? 'Bom dia!' : hour >= 12 && hour < 18 ? 'Boa tarde!' : 'Boa noite!';
  return <div className="login-greeting">
    <span className="login-greeting-mark" aria-hidden="true"><img src={matracaSymbol} alt="" width={31} height={22} /></span>
    <h1>{greeting} <em>Bom ter você por aqui.</em></h1>
  </div>;
}

export function LoginTips({ organizationReady }: { organizationReady: boolean }) {
  const [{ tips, selectedId }, setCarousel] = useState({
    tips: defaultLoginTips, selectedId: defaultLoginTips[0].id,
  });
  const [paused, setPaused] = useState(false);
  const [hidden, setHidden] = useState(() => document.hidden);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const changeMotion = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    const changeVisibility = () => setHidden(document.hidden);
    motion.addEventListener('change', changeMotion);
    document.addEventListener('visibilitychange', changeVisibility);
    return () => {
      motion.removeEventListener('change', changeMotion);
      document.removeEventListener('visibilitychange', changeVisibility);
    };
  }, []);

  useEffect(() => {
    if (!organizationReady) return;
    const controller = new AbortController();
    void apiJson<{ tips: LoginTip[] }>('/api/login-tips', { signal: controller.signal }).then(result => {
      if (controller.signal.aborted || !Array.isArray(result?.tips)) return;
      setCarousel(current => {
        const sameOrder = current.tips.length === result.tips.length
          && current.tips.every((tip, index) => tip.id === result.tips[index].id);
        return { tips: result.tips, selectedId: sameOrder ? current.selectedId : result.tips[0]?.id ?? '' };
      });
    }).catch(() => {
      // The bundled tips are available during network failures.
    });
    return () => controller.abort();
  }, [organizationReady]);

  if (!tips.length) return null;
  const current = activeTipIndex(tips, selectedId);
  const animated = tips.length > 1 && !reducedMotion;
  const playing = animated && !paused && !hidden;

  function move(direction: 1 | -1) {
    setCarousel(state => {
      if (!state.tips.length || state.selectedId !== selectedId) return state;
      const index = activeTipIndex(state.tips, selectedId);
      const next = (index + direction + state.tips.length) % state.tips.length;
      return { tips: state.tips, selectedId: state.tips[next].id };
    });
  }

  function select(direction: 1 | -1) {
    setPaused(true);
    move(direction);
  }

  return <section className="login-tips" aria-label="Dicas de oratória" aria-roledescription="carrossel"
    onFocusCapture={event => {
      if (event.target.matches(':focus-visible')) setPaused(true);
    }}>
    <div className="login-tips-heading">
      <h2>Dicas de oratória</h2>
      {tips.length > 1 && <span>{current + 1} de {tips.length}</span>}
    </div>
    <div className="login-tips-slides" aria-live={playing ? 'off' : 'polite'} aria-atomic="true">
      {tips.map((tip, index) => <div key={tip.id} className="login-tip-slide" aria-hidden={index !== current}>
        <h3>{tip.title}</h3>
        <p>{tip.text}</p>
      </div>)}
    </div>
    {tips.length > 1 && <>
      <div className="login-tips-timeline" aria-hidden="true">
        {tips.map((tip, index) => <span key={tip.id} className="login-tips-segment"
          data-state={index < current ? 'complete' : index === current ? 'current' : 'upcoming'}>
          {index === current && animated && <span className="login-tips-progress" data-playing={playing}
            onAnimationEnd={() => move(1)} />}
        </span>)}
      </div>
      <div className="login-tips-controls">
        <button type="button" aria-label="Dica anterior" onClick={() => select(-1)}><ChevronLeft size={19} aria-hidden="true" /></button>
        {animated && <button type="button" className="login-tips-toggle" onClick={() => setPaused(value => !value)}>
          {paused ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />}
          {paused ? 'Retomar dicas' : 'Pausar dicas'}
        </button>}
        <button type="button" aria-label="Próxima dica" onClick={() => select(1)}><ChevronRight size={19} aria-hidden="true" /></button>
      </div>
    </>}
  </section>;
}
