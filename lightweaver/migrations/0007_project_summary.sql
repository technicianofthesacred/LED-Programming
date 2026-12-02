-- A small summary of the current revision of each project for library lists: LED
-- count, GPIO pins, strip count and a point preview (src/lib/projectSummary.js).
-- Written with every revision. Older rows read as having no summary.
ALTER TABLE projects ADD COLUMN summary_json TEXT;
