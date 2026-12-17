// The numeric windows are rolling hours. Magpie's "30d" preset uses calendar days.
export const rollingHours = [5, 24, 168, 720]
export const periods = [...rollingHours, "all"]
