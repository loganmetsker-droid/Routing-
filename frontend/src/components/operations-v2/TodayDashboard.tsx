import type { ReactNode } from 'react';
import { ArrowForwardOutlined, AssignmentIndOutlined, CalendarTodayOutlined, CheckCircleOutlineOutlined, DescriptionOutlined, LocalShippingOutlined, RouteOutlined, WarningAmberOutlined } from '@mui/icons-material';
import type { TodayModel } from '../../pages/todayDashboardModel';
import './today-dashboard.css';

type Props = { model: TodayModel; map: ReactNode; onNavigate: (to: string) => void; updatedAt?: number; refreshing?: boolean; sample?: boolean };
const time = (value?: string | number) => value ? new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—';

export default function TodayDashboard({ model, map, onNavigate, updatedAt, refreshing, sample = false }: Props) {
  const metrics = [
    { value: model.stops, label: sample ? 'stops today' : 'stops in view', Icon: LocalShippingOutlined, tone: 'stops-metric' },
    { value: model.completed, label: 'completed', Icon: CheckCircleOutlineOutlined, tone: 'completed-metric' },
    { value: model.active, label: 'active routes', Icon: RouteOutlined, tone: 'routes-metric' },
    { value: model.exceptions, label: 'open exceptions', Icon: WarningAmberOutlined, tone: model.exceptions ? 'attention-metric' : 'stops-metric' },
  ];
  return <section className="today-dashboard" data-testid="operations-dashboard-page" aria-label="Today dashboard">
    <div className="today-overview">
    <div className="today-heading">
      <div><h1>Today</h1><p>Here’s what needs your attention.</p></div>
      <div className="today-primary"><button className="today-button primary" onClick={() => onNavigate('/dispatch')}>Open dispatch <ArrowForwardOutlined /></button>{sample && <small>DESIGN REVIEW · SAMPLE DATA</small>}</div>
    </div>
    <div className="today-context"><span><CalendarTodayOutlined />{new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</span><span className="today-scope">Current dispatch board · all loaded routes</span></div>
    <div className="today-metrics" role="group" aria-label="Dispatch summary">{metrics.map(({ value, label, Icon, tone }) => <div className={tone} key={label}><Icon /><div><strong>{value}</strong><span>{label}</span></div></div>)}</div>
    </div>
    <div className="today-columns">
      <div className="today-column">
        <section className="today-panel today-attention-panel"><div className="today-panel-heading"><h2>Needs attention</h2><span className="today-count">{model.attention.length} {model.attention.length === 1 ? 'item' : 'items'}</span></div>
          {model.attention.length ? model.attention.map((item) => <div className="today-attention-row" key={item.id}>
            {item.kind === 'exception' ? <WarningAmberOutlined className="attention-icon" /> : item.kind === 'driver' ? <AssignmentIndOutlined className="attention-icon" /> : <DescriptionOutlined className="proof-icon" />}
            <div><h3>{item.title}</h3><p>{item.detail}</p></div><button className="today-link" onClick={() => onNavigate(item.to)}>{item.action}<ArrowForwardOutlined /></button>
          </div>) : <div className="today-empty"><CheckCircleOutlineOutlined /><h3>No items need attention</h3><p>No open exceptions, missing driver assignments, or confirmed proof gaps in this board.</p></div>}
        </section>
        <section className="today-panel today-progress-panel"><div className="today-panel-heading"><h2>Route progress</h2><button className="today-link" onClick={() => onNavigate('/dispatch')}>View all {model.routes.length || ''} routes<ArrowForwardOutlined /></button></div>
          {model.routes.length ? <div className="today-table-scroll" role="region" aria-label="Route progress table" tabIndex={0}><table><thead><tr><th scope="col">Route</th><th scope="col">Driver</th><th scope="col">Stops</th><th scope="col">Status</th><th scope="col">Last update</th></tr></thead><tbody>{model.routes.slice(0, 4).map((route) => <tr key={route.id}><td><button className="today-route-link" onClick={() => onNavigate(route.to)} title={route.label}>{route.label}</button></td><td>{route.driver}</td><td className="nowrap">{route.stops}</td><td><span className={`today-status ${route.tone}`}><span />{route.status}</span></td><td className="nowrap">{time(route.updatedAt)}</td></tr>)}</tbody></table></div> : <div className="today-empty"><RouteOutlined /><h3>Your route day starts here</h3><p>Build a plan to start tracking route progress.</p><button className="today-link" onClick={() => onNavigate('/routing')}>Plan routes <ArrowForwardOutlined /></button></div>}
        </section>
      </div>
      <div className="today-column"><section className="today-panel today-map-panel"><div className="today-panel-heading"><h2>On the road</h2><button className="today-link" onClick={() => onNavigate('/tracking')}>Open map<ArrowForwardOutlined /></button></div>{map}<p className="today-map-note">Route overview · Same map style across your workspace</p></section>
        <section className="today-panel today-activity-panel"><div className="today-panel-heading"><h2>Latest activity</h2></div>{model.activity.length ? <div className="today-activity">{model.activity.map((event) => <div key={event.id}><time dateTime={event.at}>{time(event.at)}</time>{event.kind === 'exception' ? <WarningAmberOutlined className="attention-icon" /> : <CheckCircleOutlineOutlined className="success-icon" />}<div><p>{event.title}</p><small>{event.detail}</small></div></div>)}</div> : <p className="today-empty-copy">No timestamped route activity has been recorded.</p>}</section>
      </div>
    </div>
    <p className="today-updated" role="status">{refreshing ? 'Refreshing board…' : updatedAt ? `Board fetched at ${time(updatedAt)}` : 'Awaiting board update'} · Times shown in your local timezone</p>
  </section>;
}
