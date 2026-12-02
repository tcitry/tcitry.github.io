import {useState} from 'react';
import {CalendarDate, CalendarDateTime} from '@internationalized/date';
import {I18nProvider} from 'react-aria-components';
import {Tooltip} from '@heroui/react';
import {Agenda, useAgenda} from '@heroui-pro/react/agenda';
import './timeline-agenda.css';

export interface TimelineAgendaEvent {
  id: string;
  title: string;
  detail: string;
  date: string;
  kind: string;
  color: string;
}

function dateTime(value: string, hour: number, minute: number) {
  const [year, month, day] = value.split('-').map(Number);
  return new CalendarDateTime(year, month, day, hour, minute);
}

/** Read-only month overview. Clicking an event scrolls to that timeline entry. */
export default function TimelineAgenda({events, focus}: {events: TimelineAgendaEvent[]; focus: {year: number; month: number; day: number}}) {
  return <I18nProvider locale="zh-CN">
    <TimelineAgendaCalendar events={events} focus={focus} />
  </I18nProvider>;
}

function EventLabel({title, detail, portal}: {title: string; detail: string; portal: HTMLElement | null}) {
  const preview = detail.trim() && detail.trim() !== title.trim() ? detail : '';
  if (!preview) return <span className="timeline-agenda__event-label">{title}</span>;
  return <Tooltip delay={400}>
    <Tooltip.Trigger className="timeline-agenda__event-label">{title}</Tooltip.Trigger>
    <Tooltip.Content className="timeline-agenda__preview" placement="bottom" offset={6} UNSTABLE_portalContainer={portal ?? undefined}>{preview}</Tooltip.Content>
  </Tooltip>;
}

function TimelineAgendaCalendar({events, focus}: {events: TimelineAgendaEvent[]; focus: {year: number; month: number; day: number}}) {
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const details = new Map(events.map((event) => [event.id, event.detail || event.title]));
  const agenda = useAgenda({
    view: 'month',
    defaultDate: new CalendarDate(focus.year, focus.month, focus.day),
    events: events.map((event) => ({
      id: event.id,
      title: event.title,
      start: dateTime(event.date, 0, 0),
      end: dateTime(event.date, 23, 59),
      color: event.color,
      isAllDay: true,
      isReadOnly: true,
    })),
    onEventSelect(id) {
      if (!id) return;
      const target = document.getElementById(id);
      if (!target) return;
      history.replaceState(null, '', `#${id}`);
      target.scrollIntoView({behavior: 'smooth', block: 'start'});
    },
  });

  return <div ref={setPortal} className="timeline-agenda" data-timeline-agenda data-book-island data-agenda-focus={`${focus.year}-${String(focus.month).padStart(2, '0')}`}>
    <Agenda {...agenda}>
      <Agenda.Header>
        {/* Month label stays an h2. TimelineHeader owns the only page h1. */}
        <h2 className={agenda.slots.heading()} data-slot="agenda-heading">{agenda.heading}</h2>
        <Agenda.Navigation>
          <Agenda.NavButton slot="previous" />
          <Agenda.TodayButton>今天</Agenda.TodayButton>
          <Agenda.NavButton slot="next" />
        </Agenda.Navigation>
      </Agenda.Header>
      <Agenda.Body>
        <Agenda.MonthGrid>
          {agenda.visibleWeeks.map((week) => {
            const layout = agenda.getMonthRowLayout(week);
            const key = week[0].toString();
            return <Agenda.MonthRow key={key} spanningRowCount={layout.rowCount}>
              {layout.items.map((item) => <Agenda.MonthSpanningEvent key={item.event.id} colSpan={item.colSpan} colStart={item.colStart} event={item.event} row={item.row}>
                <EventLabel title={item.event.title} detail={details.get(item.event.id) || item.event.title} portal={portal} />
              </Agenda.MonthSpanningEvent>)}
              {week.map((day) => <Agenda.MonthCell date={day} key={day.toString()} spanningRowCount={layout.rowCount}>
                {agenda.getPerCellEvents(day, week).map((event) => <Agenda.MonthEvent event={event} key={event.id}>
                  <EventLabel title={event.title} detail={details.get(event.id) || event.title} portal={portal} />
                </Agenda.MonthEvent>)}
              </Agenda.MonthCell>)}
            </Agenda.MonthRow>;
          })}
        </Agenda.MonthGrid>
      </Agenda.Body>
    </Agenda>
  </div>;
}
