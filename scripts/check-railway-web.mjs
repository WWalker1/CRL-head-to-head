const required = [
  'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY', 'CLASH_ROYALE_API_KEY',
];
if (process.env.MODEL_TOOLS_ENABLED === '1') {
  required.push('MODEL_SERVICE_URL', 'MODEL_SERVICE_TOKEN');
}
if (process.env.R2_HISTORY_ENABLED === '1') {
  required.push('R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY');
}
const missing = required.filter(name => !process.env[name]?.trim());
if (missing.length) throw new Error(`Missing web configuration: ${missing.join(', ')}`);
