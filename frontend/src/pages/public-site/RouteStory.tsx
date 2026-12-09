import { useState } from 'react';
import './routeStory.css';

const moments = [
  { label: 'Plan', time: '07:10', place: 'Loading dock', detail: 'Dispatch assigns the morning run. The driver gets the stop order.', point: [92, 217], caption: [53, 184] },
  { label: 'Dispatch', time: '09:25', place: 'River crossing', detail: 'A stop is running late. Dispatch can see which delivery needs a follow-up.', point: [326, 144], caption: [263, 113] },
  { label: 'Deliver', time: '10:40', place: 'Receiving door', detail: 'The driver records the handoff. Dispatch can pull up the proof when the customer calls.', point: [528, 71], caption: [456, 41] },
] as const;
const legs = ['M92 217H160L186 191H235L282 144H326','M326 144H386L433 97H488L514 71H528'];

// An authored schematic, not a geographic basemap, GPS feed, routing result or customer record.
function RouteDiagram({ step }: { step: number }) {
  const mark = moments[step];
  return <svg aria-hidden="true" focusable="false" className="route-story-drawing" viewBox="0 0 600 286">
    <defs>
      <pattern id="story-blocks" width="64" height="48" patternUnits="userSpaceOnUse" patternTransform="rotate(-8)">
        <rect x="4" y="4" width="23" height="16" rx="1" /><rect x="32" y="4" width="27" height="16" rx="1" />
        <rect x="4" y="25" width="55" height="18" rx="1" />
      </pattern>
      <pattern id="story-yards" width="24" height="13" patternUnits="userSpaceOnUse" patternTransform="rotate(-34)">
        <path d="M0 2H24" stroke="#454c4d" strokeWidth="2" />
      </pattern>
    </defs>
    <rect width="600" height="286" fill="#17232c" />
    <rect width="600" height="286" fill="url(#story-blocks)" />
    <path d="M367 10L394 12L413 37L394 61L361 55L350 33Z M461 187L484 171L512 195L504 224L475 221Z" fill="#334941"/>
    <path d="M19 126L113 109L185 126L206 123M452 232L495 228L549 250L602 239" fill="none" stroke="#44515a" strokeWidth="2"/>
    <path d="M0 188L85 142L168 151L201 209L124 286H0Z" fill="#293335" />
    <path d="M0 188L85 142L168 151L201 209L124 286H0Z" fill="url(#story-yards)" />
    <path d="M280 -28C230 45 309 79 328 117S307 178 358 213S435 250 432 308" fill="none" stroke="#46565e" strokeWidth="47"/>
    <path d="M280 -28C230 45 309 79 328 117S307 178 358 213S435 250 432 308" fill="none" stroke="#293e4a" strokeWidth="43"/>
    <g fill="none" stroke="#536069" strokeWidth="2.5" opacity=".75">
      <path d="M-10 103H85L130 65H214L261 18H380L431 -10M184 301L214 255H277L349 185H408L439 154H620" />
      <path d="M-10 253L42 217H160L186 191H235L282 144H386L433 97H488L514 71H620M-18 29L62 80V133L121 186V291M423 -10L395 38L413 76L380 113V154M529 301V209L495 171V80" />
    </g>
    <g className="route-story-districts" fill="#91a0a6" fontSize="10" letterSpacing="2">
      <text x="27" y="58">WEST YARDS</text><text x="388" y="258">EAST DISTRICT</text>
    </g>
    <g fill="none" strokeLinecap="round" strokeLinejoin="round">
      {legs.map((d,i)=><g key={d}><path d={d} stroke="#152028" strokeWidth="11" />
        <path d={d} stroke={step > i ? '#ffd0a6' : '#e3ac80'} strokeDasharray={step > i ? undefined : '6 5'} strokeWidth={step > i ? '4.5' : '3.5'} /></g>)}
    </g>
    {moments.map((m,i)=><g key={m.time} transform={'translate('+m.point.join(' ')+')'}>
      {step===i && <circle r="18" fill="#273138" stroke="#fdc79e" strokeWidth="1.5"/>}
      <circle r={step===i?10:7} fill={step===i?'#ffc38d':'#23313a'} stroke="#fac29a" strokeWidth="2"/>
      {step===i && <circle r="3" fill="#16222b"/>}
    </g>)}
    <g transform={'translate('+mark.caption.join(' ')+')'}><rect x="-5" y="-16" width={mark.place.length*7.8+10} height="24" rx="3" fill="#17232c"/><text fill="#fff1e2" fontSize="14" fontWeight="600">{mark.place}</text></g>
  </svg>;
}

export function RouteStory(){
  const [step,setStep] = useState(0);
  const current = moments[step];
  return <section className="route-story" aria-label="Interactive sample delivery route">
    <div className="route-story-title"><strong>The morning run</strong><span>Illustrative route</span></div>
    <RouteDiagram step={step}/>
    <fieldset className="route-story-controls"><legend>Explore this sample route</legend>
      {moments.map((moment,index)=><label key={moment.time}>
        <input type="radio" name="sample-route-moment" checked={step===index} onChange={()=>setStep(index)}/>
        <span><small>0{index+1}</small>{moment.label}</span>
      </label>)}
    </fieldset>
    <div className="route-story-entry" aria-live="polite" aria-atomic="true">
      <span className="route-story-time">{current.time}</span><div><strong>{current.place}</strong><p>{current.detail}</p></div>
    </div>
  </section>;
}
