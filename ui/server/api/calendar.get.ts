// The calendar kind, live: today and the next seven days.
// With ?from=YYYY-MM-DD&to=YYYY-MM-DD it also answers `days`: every day in that range that has
// events (at most 400 days, so one call can't ask for years).
const DAY = /^\d{4}-\d{2}-\d{2}$/

export default defineEventHandler(async (event) => {
  const q = getQuery(event)
  const ranged = DAY.test(String(q.from ?? "")) && DAY.test(String(q.to ?? ""))
  return source("Calendar", async () => {
    const today = new Date().toISOString().slice(0, 10)
    let from = today, to = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10)
    if (ranged) {
      from = String(q.from); to = String(q.to)
      if (to < from) throw new Error("Calendar: `to` is before `from`")
      if ((Date.parse(to) - Date.parse(from)) / 864e5 > 400) throw new Error("Calendar: ask for 400 days at most")
    }
    const r = await live("calendar", { what: "range", from: from < today ? from : today, to: to > today ? to : today })
    const all = Object.entries(r.days ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([date, events]) => ({ date, events }))
    const week = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10)
    return {
      connector: r.connector,
      fetched: r.fetched,
      today: (r.days ?? {})[today] ?? [],
      upcoming: all.filter((d) => d.date > today && d.date <= week && (d.events as any[]).length),
      ...(ranged ? { from, to, days: all.filter((d) => d.date >= from && d.date <= to && (d.events as any[]).length) } : {}),
    }
  }, ranged ? 60000 : 30000)
})
