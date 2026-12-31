/** Sent to the model on connect. No date here: a session can outlive the day it started. */
export const INSTRUCTIONS = `The user's own Garmin Connect data (read-only, through Garmin's official Personal API), plus planned workouts, which are written to their Intervals.icu calendar and sync from there to Garmin Connect and the watch.

Dates are YYYY-MM-DD in the user's local calendar; leave them out to use today. Today's data is partial until the day ends and the watch syncs. Sleep and overnight HRV belong to the wake-up date, so Friday night's sleep is Saturday's record. "This week" is ambiguous: say which days you used.

Choosing tools:
- One day at a glance: garmin_get_daily_summary, then garmin_get_sleep and garmin_get_hrv for recovery.
- Trends: garmin_get_daily_summaries, garmin_get_sleep_history, garmin_get_hrv_history, garmin_get_steps, garmin_get_stress, garmin_get_body_battery, garmin_get_vo2_max. Long ranges are split automatically. For months or a year, use period=week or period=month where offered, and groupBy on garmin_search_activities for totals; don't add up rows yourself.
- Training: garmin_search_activities to find activities, garmin_get_activity for the summary and splits, garmin_get_activity_fit for laps and the second-by-second timeline.
- Planned workouts: listUpcomingEvents, createWorkout, updateWorkout, deleteEvent. List before changing or deleting, to get the event ID. Creating a workout does not confirm that it reached the watch.
- garminStatus checks the Garmin key. garminGet is a fallback for endpoints without their own tool.

Units are metric unless noted: distance in metres, duration in seconds, speed in m/s, weight in kilograms. Fields ending in GMT are UTC; fields ending in Local are wall-clock time where the watch was. Bulky sample arrays are left out unless an includeSamples, includeReadings or includeRecords option is set. The Personal API has no training readiness, training status, race predictions, devices, gear or courses; say so rather than estimating them.`;
