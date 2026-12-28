//! When Kaizen runs by itself: daily or weekly, while Fabricator is open. A
//! time that passed while it was closed runs once Fabricator opens again.

use std::path::Path;
use std::time::Duration as Wait;

use chrono::{DateTime, Datelike, Duration, FixedOffset, Local, NaiveTime, TimeZone, Utc};
use tauri::{AppHandle, Manager};

use super::model::Trigger;
use super::spec::{self, Schedule};
use super::{begin, saved, setup, start_run};
use crate::services::{project_locks, store, team};
use crate::state::AppState;
use crate::types::StudioProject;

/// How long after launch the first look waits, so it doesn't slow the start.
const FIRST_LOOK: Wait = Wait::from_secs(90);
const EVERY: Wait = Wait::from_secs(60);

/// The times around `now`, a little over a week each way, when `schedule` runs.
fn times<Z: TimeZone>(schedule: &Schedule, now: DateTime<Utc>, local: &Z) -> Vec<DateTime<Utc>> {
  let (at, on, utc) = match schedule {
    Schedule::Day { at, utc } => (at, None, utc),
    Schedule::Week { on, at, utc } => match spec::weekday(on) {
      Some(day) => (at, Some(day), utc),
      None => return Vec::new(),
    },
    Schedule::Off | Schedule::Other { .. } => return Vec::new(),
  };
  let Some(minutes) = spec::minutes(at) else { return Vec::new() };
  match utc.and_then(|minutes| FixedOffset::east_opt(minutes * 60)) {
    Some(zone) => days(&zone, now, minutes, on),
    None => days(local, now, minutes, on),
  }
}

fn days<Z: TimeZone>(zone: &Z, now: DateTime<Utc>, minutes: u32, on: Option<u32>) -> Vec<DateTime<Utc>> {
  let today = now.with_timezone(zone).date_naive();
  let Some(time) = NaiveTime::from_hms_opt(minutes / 60, minutes % 60, 0) else { return Vec::new() };
  (-8..=8)
    .filter_map(|offset| today.checked_add_signed(Duration::days(offset)))
    .filter(|day| on.is_none_or(|on| day.weekday().num_days_from_monday() == on))
    .filter_map(|day| {
      let at = day.and_time(time);
      // The hour that's skipped when clocks go forward runs an hour later.
      let there = zone.from_local_datetime(&at).earliest();
      there.or_else(|| zone.from_local_datetime(&(at + Duration::hours(1))).earliest())
    })
    .map(|at| at.with_timezone(&Utc))
    .collect()
}

/// The last time `schedule` came round, by `now`.
pub fn last<Z: TimeZone>(schedule: &Schedule, now: DateTime<Utc>, local: &Z) -> Option<DateTime<Utc>> {
  times(schedule, now, local).into_iter().filter(|at| *at <= now).max()
}

/// The next time it comes round, after `now`.
pub fn next<Z: TimeZone>(schedule: &Schedule, now: DateTime<Utc>, local: &Z) -> Option<DateTime<Utc>> {
  times(schedule, now, local).into_iter().filter(|at| *at > now).min()
}

/// Watch every app's schedule for as long as Fabricator runs. Apps take turns.
pub fn watch(app: &AppHandle) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(FIRST_LOOK).await;
    loop {
      if store::kaizen_enabled() {
        for project in store::get_state().projects {
          look(&app, &project).await;
        }
      }
      tokio::time::sleep(EVERY).await;
    }
  });
}

/// Run `project`'s Kaizen if it's time to.
async fn look(app: &AppHandle, project: &StudioProject) {
  let (id, root) = (project.id.as_str(), Path::new(&project.path));
  // It can be turned off while another app has its turn.
  if !store::kaizen_enabled() || team::is_team_project(project) {
    return;
  }
  let Some(Ok(spec)) = spec::read(root) else { return };
  let (memory, now) = (saved::shared(), Utc::now());
  let Ok(known) = memory.read(id) else { return };
  if known.schedule.as_ref() != Some(&spec.schedule) {
    let _ = memory.update(id, |saved| saved.follow(&spec.schedule, now));
    return;
  }
  let Some(at) = known.due(now, &Local) else { return };
  let has = setup(project);
  if !(has.published && has.telemetry_on && has.rayfin_ok) {
    let _ = memory.update(id, |saved| saved.settle(at, now, None));
    return;
  }
  // Code that's being changed isn't worth reading: it waits for the next look.
  if app.state::<AppState>().mutations.busy(id) {
    return;
  }
  // The window that has the app open runs it, and shows it.
  let windows = project_locks::shared();
  if windows.take(id).is_err() {
    return;
  }
  windows.give(id);
  let Ok(turn) = begin(id) else { return };
  // Another window may have run it just before. Without a note that this one
  // does, it would start over and over.
  if memory.load(id).due(now, &Local) != Some(at) || memory.update(id, |saved| saved.start(now)).is_err() {
    return;
  }
  let run = start_run(app, project, Trigger::Schedule, turn).await;
  if store::find_project(id).is_some() {
    let _ = memory.update(id, |saved| saved.settle(at, Utc::now(), run.problem.as_ref()));
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn finds_the_times_around_now() {
    let pacific = FixedOffset::west_opt(8 * 3600).unwrap();
    // Monday, December 28th, 2026, 8:30 in the morning.
    let now = Utc.with_ymd_and_hms(2026, 12, 28, 16, 30, 0).unwrap();
    let utc = |day: u32, hour: u32| Utc.with_ymd_and_hms(2026, 12, day, hour, 0, 0).single();
    let day = Schedule::Day { at: "09:00".into(), utc: None };
    assert_eq!((last(&day, now, &pacific), next(&day, now, &pacific)), (utc(27, 17), utc(28, 17)));
    let monday = Schedule::Week { on: "monday".into(), at: "09:00".into(), utc: None };
    assert_eq!((last(&monday, now, &pacific), next(&monday, now, &pacific)), (utc(21, 17), utc(28, 17)));
    let there = Schedule::Week { on: "monday".into(), at: "09:00".into(), utc: Some(0) };
    assert_eq!(last(&there, now, &pacific), utc(28, 9));
    assert_eq!(next(&Schedule::Off, now, &pacific), None);
    assert_eq!(next(&Schedule::Other { text: "hourly".into() }, now, &pacific), None);
  }
}
