import {CalendarDate, CalendarDateTime} from '@internationalized/date';
import {I18nProvider} from 'react-aria-components';
import {Agenda, useAgenda} from '@heroui-pro/react/agenda';
import {Segment} from '@heroui-pro/react/segment';
import './timeline-agenda.css';

export interface TimelineAgendaEvent {
  id: string;
  title: string;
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

function TimelineAgendaCalendar({events, focus}: {events: TimelineAgendaEvent[]; focus: {year: number; month: number; day: number}}) {
  const agenda = useAgenda({
    defaultView: 'month',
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

  return <div className="timeline-agenda" data-timeline-agenda data-agenda-focus={`${focus.year}-${String(focus.month).padStart(2, '0')}`}>
    <Agenda {...agenda}>
      <Agenda.Header>
        {/* Month label stays an h2. TimelineView owns the only page h1. */}
        <h2 className={agenda.slots.heading()} data-slot="agenda-heading">{agenda.heading}</h2>
        <Agenda.ViewSelector>
          <Segment.Item id="month">月</Segment.Item>
          <Segment.Item id="week">周</Segment.Item>
          <Segment.Item id="day">日</Segment.Item>
        </Agenda.ViewSelector>
        <Agenda.Navigation>
          <Agenda.NavButton slot="previous" />
          <Agenda.NavButton slot="next" />
        </Agenda.Navigation>
      </Agenda.Header>
      <Agenda.Body>
        {agenda.view === 'month' ? <Agenda.MonthGrid>
          {agenda.visibleWeeks.map((week) => {
            const layout = agenda.getMonthRowLayout(week);
            const key = week[0].toString();
            return <Agenda.MonthRow key={key} spanningRowCount={layout.rowCount}>
              {layout.items.map((item) => <Agenda.MonthSpanningEvent key={item.event.id} colSpan={item.colSpan} colStart={item.colStart} event={item.event} row={item.row} />)}
              {week.map((day) => <Agenda.MonthCell date={day} key={day.toString()} spanningRowCount={layout.rowCount}>
                {agenda.getPerCellEvents(day, week).map((event) => <Agenda.MonthEvent event={event} key={event.id} />)}
              </Agenda.MonthCell>)}
            </Agenda.MonthRow>;
          })}
        </Agenda.MonthGrid> : <>
          <Agenda.WeekHeader />
          <Agenda.TimeGrid />
        </>}
      </Agenda.Body>
    </Agenda>
  </div>;
}
