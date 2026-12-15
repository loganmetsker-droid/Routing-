import { useState } from 'react';
import { Button, Dialog, DialogContent, DialogTitle } from '@mui/material';
import { sampleFleetAlt } from './publicSiteData';
import './routeStory.css';

const stages = [
  {
    label: 'Plan',
    image: '/marketing/fleet-planning.png',
    alt: 'Route list beside a map of planned stops. Dashed lines show the visit order, not driving directions.',
    detail: 'Check stop order and unassigned work before releasing a route.',
  },
  {
    label: 'Dispatch',
    image: '/marketing/fleet-dispatch.png',
    alt: sampleFleetAlt.dispatch,
    detail: 'Compare planned and actual arrival without leaving the fleet map.',
  },
  {
    label: 'Deliver',
    image: '/marketing/fleet-delivery.png',
    alt: 'The same late stop, with its arrival recorded and a signature still needed before completion.',
    detail: 'See what proof is still needed before closing the route.',
  },
] as const;

export function RouteStory() {
  const [step, setStep] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const current = stages[step];
  return (
    <section className="route-story" aria-label="Interactive sample delivery route">
      <button type="button" className="route-story-image" aria-haspopup="dialog"
        aria-label={`Enlarge ${current.label} example`} onClick={() => setExpanded(true)}>
        <img key={current.image} src={current.image} alt={current.alt} fetchPriority="high" />
      </button>
      <div className="route-story-entry" aria-live="polite" aria-atomic="true">
        <span>Sample fleet · {current.label}</span>
        <span className="route-story-hint">Select to enlarge</span>
      </div>
      <p className="route-story-description">{current.alt}</p>
      <fieldset className="route-story-controls">
        <legend>Explore this sample route</legend>
        {stages.map(({ label }, index) => (
          <label key={label}>
            <input type="radio" name="sample-route-moment" checked={step === index} onChange={() => setStep(index)} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <Dialog open={expanded} onClose={() => setExpanded(false)} fullWidth maxWidth="lg" aria-labelledby="route-story-title">
        <DialogTitle id="route-story-title">Sample fleet · {current.label}</DialogTitle>
        <DialogContent dividers tabIndex={0} role="region" aria-label="Scrollable sample workspace">
          <img className="route-story-full" src={current.image} alt={current.alt} />
          <p>{current.detail}</p>
        </DialogContent>
        <Button onClick={() => setExpanded(false)} sx={{ alignSelf: 'flex-end', m: 1 }}>Close preview</Button>
      </Dialog>
    </section>
  );
}
