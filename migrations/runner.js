'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  getPostgresSslConfig,
  stripPostgresSslConnectionStringOptions
} = require('../postgres-ssl');

const LOCK_KEY_1 = 20261117;
const LOCK_KEY_2 = 1;

// Reviewed migration inventory for NEURAL-FACTORY. Any SQL change requires
// explicit review and a matching SHA-256 update in this manifest.
const APPROVED_MIGRATION_CHECKSUMS = Object.freeze({
  '001_foundation_database.sql': '5a47542cfbb66e814308072f842a182f837d9b1a9747060b6517788764c8724f',
  '002_distributed_bot_worker_indexes.sql': 'b2d6ca25efa36c9dc74cf78028548fec7ea2f6e1d8f49412c52d244dee46e87e',
  '003_bot_runtime_commands.sql': '4ff5d6a92662018fdb2d0fad1b047df3ccc86095ab5ca8f32aa4783a41224e01',
  '004_manager_command_recovery.sql': '9b6b11d4a624a8d1ce46bf65fd6b0b76cf3d2eef7bdb91f9bc7f114e1caf29d1',
  '005_worker_health_heartbeats.sql': 'ccdbcd7ebc8aaeb66ce924d06fa2d00ac89232025292a675872a80c180c2a947',
  '006_auto_remediation_audit.sql': 'e586d2edff10d8dc398775b56ae6475cd2aa1d7e5ceea21736f8570b621a9927',
  '007_platform_bot_inbox.sql': 'c3cb9414370e9e3b467b763bc43d2c3d90d026552082fe7553af8acbdffe3277',
  '20261118_bot_runtime_status.sql': 'cea92604a46b20c84d5a0c9e2dda1a008f5433f9adff394239db0ef176ae2009',
  '20261119_bot_inbound_update_lease_owner.sql': '70e69f5bc3f2bd2eb59356631dbb67a77246961aeaead587b21359dd5a8a17cf',
  '20261119_bot_update_transport.sql': '1c57cfc0efa0375708a5b62fcfa86d4be7bb2604436f00d0ce3bb8b084e688da',
  '20261120_telegram_conversation_idempotency.sql': 'f4d18b8d428de7040c99b3bde115ff03116320f5853529cee426478f2a89f9ef',
  '20261123_bot_runtime_lease_fencing.sql': '2384139fdd964c657ef9ce7257d6924bba5d3f19de4fd45cc0a97a429192d244',
  '20261123_product_engine_records.sql': '55e0f336be78c72bedb854f60f7b3696e691c2135d24d7358f9959fdab37101c',
  '20261123_product_engine_conversation_sessions.sql': 'a419ccf7ee76aebc0af90802caa5223dd10a126a745497a0be80d65d22dba26a',
  '20261123_product_engine_conversation_outbox_fencing.sql': '0b60d642c1b7c237b4b3f2fbbcfd990acf349eaf80373c5284b1b4687b4bb2af',
  '20261123_product_engine_result_notifications.sql': 'df9a86d897bd5c1f665651bc644d1412e049d9590a80f220a22783cc56872c10',
  '20261123_product_games_engine.sql': 'ab95f0be3f9b4b7807763b7a25d4eb89f6108855283637a3726586fcf1181222',
  '20261124_product_capability_registry.sql': '10990c5b40aaa3cc4d329fa54094cbf065152e85cdc4a7a04dbdfdcf656226c3',
  '20261125_deprecate_games_product.sql': '7fb09b78417a3efd683afd62aa25f50b97b3c01a4efe2d7d8dd6bcbf1d7750d4',
  '20261126_immutable_registry_definitions.sql': '4c144c8ccfd683d24e44e0b232c46e7835279ec9bb76a3ea6da22ffc6a0bfb5a',
  '20261124_project_ai_job_retry_cycles.sql': '7217da8c067b44c8cc5aa0c85d8fa2a347918738fbc2775c45da32a671a228bc',
  '20261125_project_ai_job_updated_at.sql': '43df535e27da19968c006f923d440d2ebc0938cb989915e6811e9397a45f180f',
  '20261125_platform_ingress_role_grants.sql': 'e69c694bdcca01e78aef3f94a411144b3824e7a9ec6543afcd0da66bc1f3b2c8',
  '20261124_store_catalog_inventory.sql': 'a23a831d224a18a1f3580e579ff5e0aa5e663e7c64ab1efd15047dc882e8313a',
  '20261124_store_customer_carts.sql': '140fb384a1d62fea34322a9a30554a4095584ea11ead1a6316cca4fd7013d669',
  '20261124_restaurant_native_menu.sql': '2f147ced2110986537cdd75140918c34fb3ae2f3be1cedd861ec256f0f3e6744',
  '20261124_booking_native_slots.sql': 'acc62248fcd7b275efdd70bedd233e562daa7cf9a766a5844552052b9922f6ed',
  '20261124_service_native_catalog.sql': '649cb1ddc34352649023e092c4ed970a58bccacfac9495c9c4b0ded9a2fb67d1',
  '20261124_project_staff_registry.sql': '4705b2df459f372fea4ca48b85f9c0663101f1451808725fdc218a395bf79690',
  '20261124_media_rights_catalog.sql': '65cd4c130d4577101cb832d4b29f2022a85a19c9b8df92c2d1f99138affbcfa3',
  '20261124_topups_manual_fulfillment.sql': '580f4f85d256b8e4ce121402344efc4edc98a1daa50c4ab0bea00bef07084026',
  '20261124_project_staff_topups_permission.sql': '1534dadb39643259f7ecd7d8650a32723359658c585b741056900c3e5a1fef6e',
  '20261124_manual_payment_intents.sql': 'eefb3c3c5090ef1bd4889bb1a173cb2198b1edcba4e6e02663e971d7393afe16',
  '20261124_project_staff_payments_permission.sql': '37ee2567399a7b7380ee53e6ddcf5e3f6a22890f64857826b4ff9f510fd73565',
  '20261127_product_engine_record_bot_binding.sql': '7bc28c93d59b48d5fd06ad364624f46c971d1b5036eea0c50086bc5cf396fc5e'
});


const APPROVED_MIGRATION_FILES = Object.freeze(Object.keys(APPROVED_MIGRATION_CHECKSUMS));

// Historical rows outside the current SQL manifest are never replayed and
// their NULL checksums are never fabricated. They may be skipped only when
// their exact, version-specific final schema invariants are present.
const LEGACY_LEDGER_SCHEMA_CHECKS = Object.freeze({
  '000_staging_bootstrap': "SELECT (NOT EXISTS (SELECT 1 FROM (VALUES ('telegram_bots','id','int8','NO','nextval(''telegram_bots_id_seq''::regclass)'),('telegram_bots','name','text','NO',NULL),('telegram_bots','username','text','YES',NULL),('telegram_bots','active','bool','NO','TRUE'),('telegram_bots','created_at','timestamptz','NO','NOW()'),('telegram_bots','token_ciphertext','text','YES',NULL),('telegram_bots','token_iv','text','YES',NULL),('telegram_bots','token_auth_tag','text','YES',NULL),('telegram_bots','token_fingerprint','text','YES',NULL),('clients','id','int8','NO','nextval(''clients_id_seq''::regclass)'),('clients','telegram_user_id','int8','NO',NULL),('clients','telegram_username','text','YES',NULL),('clients','first_name','text','YES',NULL),('clients','created_at','timestamptz','NO','NOW()'),('client_projects','id','int8','NO','nextval(''client_projects_id_seq''::regclass)'),('client_projects','client_id','int8','NO',NULL),('client_projects','name','text','NO',NULL),('client_projects','business_type','text','YES',NULL),('client_projects','status','text','NO','''collecting_requirements'''),('client_projects','created_at','timestamptz','NO','NOW()'),('client_projects','updated_at','timestamptz','NO','NOW()'),('client_conversations','id','int8','NO','nextval(''client_conversations_id_seq''::regclass)'),('client_conversations','project_id','int8','NO',NULL),('client_conversations','role','text','NO',NULL),('client_conversations','content','text','NO',NULL),('client_conversations','metadata','jsonb','NO','''{}''::jsonb'),('client_conversations','created_at','timestamptz','NO','NOW()'),('project_specs','id','int8','NO','nextval(''project_specs_id_seq''::regclass)'),('project_specs','project_id','int8','NO',NULL),('project_specs','version','int4','NO',NULL),('project_specs','spec','jsonb','NO','''{}''::jsonb'),('project_specs','status','text','NO','''draft'''),('project_specs','created_at','timestamptz','NO','NOW()'),('project_specs','approved_at','timestamptz','YES',NULL),('project_events','id','int8','NO','nextval(''project_events_id_seq''::regclass)'),('project_events','project_id','int8','NO',NULL),('project_events','event_type','text','NO',NULL),('project_events','details','jsonb','NO','''{}''::jsonb'),('project_events','created_at','timestamptz','NO','NOW()'),('client_intake_sessions','telegram_user_id','int8','NO',NULL),('client_intake_sessions','project_id','int8','NO',NULL),('client_intake_sessions','step','text','NO',NULL),('client_intake_sessions','data','jsonb','NO','''{}''::jsonb'),('client_intake_sessions','updated_at','timestamptz','NO','NOW()'),('project_secrets','id','int8','NO','nextval(''project_secrets_id_seq''::regclass)'),('project_secrets','project_id','int8','NO',NULL),('project_secrets','env_name','text','NO',NULL),('project_secrets','secret_ciphertext','text','NO',NULL),('project_secrets','secret_iv','text','NO',NULL),('project_secrets','secret_auth_tag','text','NO',NULL),('project_secrets','created_at','timestamptz','NO','NOW()'),('project_secrets','updated_at','timestamptz','NO','NOW()'),('project_ai_jobs','id','int8','NO','nextval(''project_ai_jobs_id_seq''::regclass)'),('project_ai_jobs','project_id','int8','NO',NULL),('project_ai_jobs','spec_version','int4','NO',NULL),('project_ai_jobs','job_type','text','NO','''analysis'''),('project_ai_jobs','status','text','NO','''queued'''),('project_ai_jobs','requested_by_admin','text','NO',NULL),('project_ai_jobs','analysis','jsonb','YES',NULL),('project_ai_jobs','error','text','YES',NULL),('project_ai_jobs','created_at','timestamptz','NO','NOW()'),('project_ai_jobs','started_at','timestamptz','YES',NULL),('project_ai_jobs','completed_at','timestamptz','YES',NULL),('project_ai_jobs','updated_at','timestamptz','NO','NOW()'),('project_ai_job_attempts','id','int8','NO','nextval(''project_ai_job_attempts_id_seq''::regclass)'),('project_ai_job_attempts','job_id','int8','NO',NULL),('project_ai_job_attempts','attempt_no','int4','NO',NULL),('project_ai_job_attempts','status','text','NO','''running'''),('project_ai_job_attempts','result','jsonb','YES',NULL),('project_ai_job_attempts','error','text','YES',NULL),('project_ai_job_attempts','created_at','timestamptz','NO','NOW()'),('project_ai_job_attempts','started_at','timestamptz','NO','NOW()'),('project_ai_job_attempts','completed_at','timestamptz','YES',NULL),('project_build_approvals','id','int8','NO','nextval(''project_build_approvals_id_seq''::regclass)'),('project_build_approvals','project_id','int8','NO',NULL),('project_build_approvals','spec_version','int4','NO',NULL),('project_build_approvals','design_job_id','int8','NO',NULL),('project_build_approvals','construction_points','jsonb','NO','''{}''::jsonb'),('project_build_approvals','construction_points_approved','bool','NO','FALSE'),('project_build_approvals','design_approved','bool','NO','FALSE'),('project_build_approvals','points_approved_by','text','YES',NULL),('project_build_approvals','design_approved_by','text','YES',NULL),('project_build_approvals','points_approved_at','timestamptz','YES',NULL),('project_build_approvals','design_approved_at','timestamptz','YES',NULL),('project_build_approvals','created_at','timestamptz','NO','NOW()'),('project_build_approvals','updated_at','timestamptz','NO','NOW()'),('project_release_candidates','id','int8','NO','nextval(''project_release_candidates_id_seq''::regclass)'),('project_release_candidates','project_id','int8','NO',NULL),('project_release_candidates','release_version','int4','NO',NULL),('project_release_candidates','spec_version','int4','NO',NULL),('project_release_candidates','design_job_id','int8','NO',NULL),('project_release_candidates','created_by','text','NO',NULL),('project_release_candidates','artifact','jsonb','NO',NULL),('project_release_candidates','artifact_sha256','text','NO',NULL),('project_release_candidates','artifact_bytes','int4','NO',NULL),('project_release_candidates','status','text','NO',NULL),('project_release_candidates','customer_telegram_id','text','NO',NULL),('project_release_candidates','created_at','timestamptz','NO','NOW()'),('project_release_candidates','updated_at','timestamptz','NO','NOW()'),('project_release_approvals','id','int8','NO','nextval(''project_release_approvals_id_seq''::regclass)'),('project_release_approvals','release_id','int8','NO',NULL),('project_release_approvals','approver_role','text','NO',NULL),('project_release_approvals','telegram_user_id','text','NO',NULL),('project_release_approvals','decision','text','NO',NULL),('project_release_approvals','created_at','timestamptz','NO','NOW()'),('project_deployment_authorizations','id','int8','NO','nextval(''project_deployment_authorizations_id_seq''::regclass)'),('project_deployment_authorizations','release_id','int8','NO',NULL),('project_deployment_authorizations','authorized_by','text','NO',NULL),('project_deployment_authorizations','status','text','NO',NULL),('project_deployment_authorizations','authorization_sha256','text','NO',NULL),('project_deployment_authorizations','created_at','timestamptz','NO','NOW()'),('schema_migrations','version','text','NO',NULL),('schema_migrations','description','text','NO',NULL),('schema_migrations','applied_at','timestamptz','NO','NOW()')) e(table_name,column_name,udt_name,is_nullable,default_expr) LEFT JOIN information_schema.columns c ON c.table_schema='public' AND c.table_name=e.table_name AND c.column_name=e.column_name WHERE c.column_name IS NULL OR c.udt_name<>e.udt_name OR c.is_nullable<>e.is_nullable OR (e.default_expr IS NULL AND c.column_default IS NOT NULL) OR (e.default_expr IS NOT NULL AND (c.column_default IS NULL OR lower(regexp_replace(c.column_default,'[[:space:]]','','g')) NOT LIKE lower(regexp_replace(e.default_expr,'[[:space:]]','','g'))||'%'))) AND NOT EXISTS (SELECT 1 FROM (VALUES ('telegram_bots','PRIMARY KEY (id)'),('clients','PRIMARY KEY (id)'),('clients','UNIQUE (telegram_user_id)'),('client_projects','PRIMARY KEY (id)'),('client_projects','FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE'),('client_conversations','PRIMARY KEY (id)'),('client_conversations','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('client_conversations','CHECK ((role = ANY (ARRAY[''client''::text, ''assistant''::text, ''admin''::text, ''system''::text])))'),('project_specs','PRIMARY KEY (id)'),('project_specs','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_specs','UNIQUE (project_id, version)'),('project_events','PRIMARY KEY (id)'),('project_events','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('client_intake_sessions','PRIMARY KEY (telegram_user_id)'),('client_intake_sessions','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_secrets','PRIMARY KEY (id)'),('project_secrets','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_secrets','UNIQUE (project_id, env_name)'),('project_secrets','CHECK ((env_name ~ ''^[A-Z][A-Z0-9_]*$''::text))'),('project_ai_jobs','PRIMARY KEY (id)'),('project_ai_jobs','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_ai_jobs','UNIQUE (project_id, spec_version, job_type)'),('project_ai_job_attempts','PRIMARY KEY (id)'),('project_ai_job_attempts','FOREIGN KEY (job_id) REFERENCES project_ai_jobs(id) ON DELETE CASCADE'),('project_ai_job_attempts','UNIQUE (job_id, attempt_no)'),('project_build_approvals','PRIMARY KEY (id)'),('project_build_approvals','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_build_approvals','FOREIGN KEY (design_job_id) REFERENCES project_ai_jobs(id) ON DELETE CASCADE'),('project_build_approvals','UNIQUE (project_id, spec_version, design_job_id)'),('project_release_candidates','PRIMARY KEY (id)'),('project_release_candidates','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_release_candidates','FOREIGN KEY (design_job_id) REFERENCES project_ai_jobs(id)'),('project_release_candidates','CHECK ((artifact_sha256 ~ ''^[a-f0-9]{64}$''::text))'),('project_release_candidates','CHECK ((artifact_bytes > 0))'),('project_release_candidates','CHECK ((status = ANY (ARRAY[''awaiting_customer''::text, ''awaiting_manager''::text, ''approved''::text, ''rejected''::text])))'),('project_release_candidates','UNIQUE (project_id, release_version)'),('project_release_approvals','PRIMARY KEY (id)'),('project_release_approvals','FOREIGN KEY (release_id) REFERENCES project_release_candidates(id) ON DELETE CASCADE'),('project_release_approvals','CHECK ((approver_role = ANY (ARRAY[''customer''::text, ''manager''::text])))'),('project_release_approvals','CHECK ((decision = ANY (ARRAY[''approved''::text, ''rejected''::text])))'),('project_release_approvals','UNIQUE (release_id, approver_role)'),('project_deployment_authorizations','PRIMARY KEY (id)'),('project_deployment_authorizations','UNIQUE (release_id)'),('project_deployment_authorizations','FOREIGN KEY (release_id) REFERENCES project_release_candidates(id) ON DELETE CASCADE'),('project_deployment_authorizations','CHECK ((status = ''authorized''::text))'),('project_deployment_authorizations','CHECK ((authorization_sha256 ~ ''^[a-f0-9]{64}$''::text))'),('schema_migrations','PRIMARY KEY (version)')) e(table_name,definition) WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.'||e.table_name) AND c.contype IN ('p','u','f','c') AND pg_get_constraintdef(c.oid)=e.definition)) AND NOT EXISTS (SELECT 1 FROM (VALUES ('telegram_bots','telegram_bots_pkey','CREATE UNIQUE INDEX telegram_bots_pkey ON public.telegram_bots USING btree (id)'),('telegram_bots','telegram_bots_token_fingerprint_idx','CREATE UNIQUE INDEX telegram_bots_token_fingerprint_idx ON public.telegram_bots USING btree (token_fingerprint) WHERE (token_fingerprint IS NOT NULL)'),('clients','clients_pkey','CREATE UNIQUE INDEX clients_pkey ON public.clients USING btree (id)'),('clients','clients_telegram_user_id_key','CREATE UNIQUE INDEX clients_telegram_user_id_key ON public.clients USING btree (telegram_user_id)'),('client_projects','client_projects_pkey','CREATE UNIQUE INDEX client_projects_pkey ON public.client_projects USING btree (id)'),('client_projects','client_projects_client_idx','CREATE INDEX client_projects_client_idx ON public.client_projects USING btree (client_id, created_at DESC)'),('client_conversations','client_conversations_pkey','CREATE UNIQUE INDEX client_conversations_pkey ON public.client_conversations USING btree (id)'),('client_conversations','client_conversations_project_idx','CREATE INDEX client_conversations_project_idx ON public.client_conversations USING btree (project_id, created_at)'),('project_specs','project_specs_pkey','CREATE UNIQUE INDEX project_specs_pkey ON public.project_specs USING btree (id)'),('project_specs','project_specs_project_id_version_key','CREATE UNIQUE INDEX project_specs_project_id_version_key ON public.project_specs USING btree (project_id, version)'),('project_events','project_events_pkey','CREATE UNIQUE INDEX project_events_pkey ON public.project_events USING btree (id)'),('project_events','project_events_project_idx','CREATE INDEX project_events_project_idx ON public.project_events USING btree (project_id, created_at DESC)'),('client_intake_sessions','client_intake_sessions_pkey','CREATE UNIQUE INDEX client_intake_sessions_pkey ON public.client_intake_sessions USING btree (telegram_user_id)'),('project_secrets','project_secrets_pkey','CREATE UNIQUE INDEX project_secrets_pkey ON public.project_secrets USING btree (id)'),('project_secrets','project_secrets_project_id_env_name_key','CREATE UNIQUE INDEX project_secrets_project_id_env_name_key ON public.project_secrets USING btree (project_id, env_name)'),('project_secrets','project_secrets_project_idx','CREATE INDEX project_secrets_project_idx ON public.project_secrets USING btree (project_id)'),('project_ai_jobs','project_ai_jobs_pkey','CREATE UNIQUE INDEX project_ai_jobs_pkey ON public.project_ai_jobs USING btree (id)'),('project_ai_jobs','project_ai_jobs_project_id_spec_version_job_type_key','CREATE UNIQUE INDEX project_ai_jobs_project_id_spec_version_job_type_key ON public.project_ai_jobs USING btree (project_id, spec_version, job_type)'),('project_ai_job_attempts','project_ai_job_attempts_pkey','CREATE UNIQUE INDEX project_ai_job_attempts_pkey ON public.project_ai_job_attempts USING btree (id)'),('project_ai_job_attempts','project_ai_job_attempts_job_id_attempt_no_key','CREATE UNIQUE INDEX project_ai_job_attempts_job_id_attempt_no_key ON public.project_ai_job_attempts USING btree (job_id, attempt_no)'),('project_ai_job_attempts','project_ai_job_attempts_job_idx','CREATE INDEX project_ai_job_attempts_job_idx ON public.project_ai_job_attempts USING btree (job_id, attempt_no DESC)'),('project_build_approvals','project_build_approvals_pkey','CREATE UNIQUE INDEX project_build_approvals_pkey ON public.project_build_approvals USING btree (id)'),('project_build_approvals','project_build_approvals_project_id_spec_version_design_job__key','CREATE UNIQUE INDEX project_build_approvals_project_id_spec_version_design_job__key ON public.project_build_approvals USING btree (project_id, spec_version, design_job_id)'),('project_build_approvals','project_build_approvals_project_idx','CREATE INDEX project_build_approvals_project_idx ON public.project_build_approvals USING btree (project_id, spec_version)'),('project_release_candidates','project_release_candidates_pkey','CREATE UNIQUE INDEX project_release_candidates_pkey ON public.project_release_candidates USING btree (id)'),('project_release_candidates','project_release_candidates_project_id_release_version_key','CREATE UNIQUE INDEX project_release_candidates_project_id_release_version_key ON public.project_release_candidates USING btree (project_id, release_version)'),('project_release_candidates','project_release_project_idx','CREATE INDEX project_release_project_idx ON public.project_release_candidates USING btree (project_id, release_version DESC)'),('project_release_candidates','project_release_one_open_per_project_idx','CREATE UNIQUE INDEX project_release_one_open_per_project_idx ON public.project_release_candidates USING btree (project_id) WHERE (status = ANY (ARRAY[''awaiting_customer''::text, ''awaiting_manager''::text]))'),('project_release_approvals','project_release_approvals_pkey','CREATE UNIQUE INDEX project_release_approvals_pkey ON public.project_release_approvals USING btree (id)'),('project_release_approvals','project_release_approvals_release_id_approver_role_key','CREATE UNIQUE INDEX project_release_approvals_release_id_approver_role_key ON public.project_release_approvals USING btree (release_id, approver_role)'),('project_deployment_authorizations','project_deployment_authorizations_pkey','CREATE UNIQUE INDEX project_deployment_authorizations_pkey ON public.project_deployment_authorizations USING btree (id)'),('project_deployment_authorizations','project_deployment_authorizations_release_id_key','CREATE UNIQUE INDEX project_deployment_authorizations_release_id_key ON public.project_deployment_authorizations USING btree (release_id)'),('schema_migrations','schema_migrations_pkey','CREATE UNIQUE INDEX schema_migrations_pkey ON public.schema_migrations USING btree (version)')) e(table_name,indexname,indexdef) WHERE NOT EXISTS (SELECT 1 FROM pg_indexes i WHERE i.schemaname='public' AND i.tablename=e.table_name AND i.indexname=e.indexname AND i.indexdef=e.indexdef))) AS verified",
  '008_customer_bot_transport_mode': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='transport_mode' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '''polling''%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_transport_mode_check' AND contype='c' AND pg_get_constraintdef(oid)='CHECK ((transport_mode = ANY (ARRAY[''polling''::text, ''webhook''::text])))') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_active_transport_idx' AND indexdef='CREATE INDEX telegram_bots_active_transport_idx ON public.telegram_bots USING btree (transport_mode, id) WHERE (active = true)')) AS verified",
  '009_customer_inbox_lease_owner': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='bot_inbound_updates' AND column_name='locked_by' AND udt_name='text' AND is_nullable='YES' AND column_default IS NULL) AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='bot_inbound_updates_processing_owner_idx' AND indexdef='CREATE INDEX bot_inbound_updates_processing_owner_idx ON public.bot_inbound_updates USING btree (locked_by, locked_at) WHERE (state = ''processing''::text)')) AS verified",
  '010_customer_webhook_processor': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='webhook_processor' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '''node''%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_webhook_processor_check' AND contype='c' AND pg_get_constraintdef(oid)='CHECK ((webhook_processor = ANY (ARRAY[''node''::text, ''cloudflare''::text])))') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_webhook_processor_idx' AND indexdef='CREATE INDEX telegram_bots_webhook_processor_idx ON public.telegram_bots USING btree (webhook_processor, transport_mode, id) WHERE (active = true)')) AS verified",
  '20261122_cloudflare_customer_queue_outbox': "SELECT (to_regclass('public.cloudflare_customer_queue_outbox') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM (VALUES ('id','int8','NO','nextval(''cloudflare_customer_queue_outbox_id_seq''::regclass)'),('job_id','int8','NO',NULL),('bot_id','int8','NO',NULL),('update_id','int8','NO',NULL),('state','text','NO','''pending'''),('attempts','int4','NO','0'),('available_at','timestamptz','NO','now()'),('locked_by','text','YES',NULL),('locked_at','timestamptz','YES',NULL),('published_at','timestamptz','YES',NULL),('last_error','text','YES',NULL),('created_at','timestamptz','NO','now()')) e(column_name,udt_name,is_nullable,default_expr) LEFT JOIN information_schema.columns c ON c.table_schema='public' AND c.table_name='cloudflare_customer_queue_outbox' AND c.column_name=e.column_name WHERE c.column_name IS NULL OR c.udt_name<>e.udt_name OR c.is_nullable<>e.is_nullable OR (e.default_expr IS NULL AND c.column_default IS NOT NULL) OR (e.default_expr IS NOT NULL AND (c.column_default IS NULL OR lower(c.column_default) NOT LIKE lower(e.default_expr)||'%'))) AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_pkey' AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (id)') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_bot_id_fkey' AND contype='f' AND pg_get_constraintdef(oid)='FOREIGN KEY (bot_id) REFERENCES telegram_bots(id) ON DELETE CASCADE') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_job_id_fkey' AND contype='f' AND pg_get_constraintdef(oid)='FOREIGN KEY (job_id) REFERENCES platform_jobs(id) ON DELETE CASCADE') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_attempts_check' AND contype='c' AND pg_get_constraintdef(oid)='CHECK ((attempts >= 0))') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_state_check' AND contype='c' AND pg_get_constraintdef(oid)='CHECK ((state = ANY (ARRAY[''pending''::text, ''publishing''::text, ''published''::text, ''cancelled''::text])))') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_outbox_dispatch_idx' AND indexdef='CREATE INDEX cloudflare_customer_outbox_dispatch_idx ON public.cloudflare_customer_queue_outbox USING btree (state, available_at, id) WHERE (state <> ''published''::text)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_job_id_key' AND indexdef='CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_job_id_key ON public.cloudflare_customer_queue_outbox USING btree (job_id)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_bot_id_update_id_key' AND indexdef='CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_bot_id_update_id_key ON public.cloudflare_customer_queue_outbox USING btree (bot_id, update_id)')) AS verified",
  '20261123_cancel_non_cloudflare_outbox': "SELECT (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_state_check' AND contype='c' AND pg_get_constraintdef(oid)='CHECK ((state = ANY (ARRAY[''pending''::text, ''publishing''::text, ''published''::text, ''cancelled''::text])))') AND NOT EXISTS (SELECT 1 FROM public.cloudflare_customer_queue_outbox AS outbox JOIN public.telegram_bots AS bot ON bot.id = outbox.bot_id WHERE bot.webhook_processor = 'node' AND outbox.state IN ('pending','publishing'))) AS verified"
});

function getMigrationChecksum(sql) {
  if (typeof sql !== 'string') {
    throw new TypeError('Migration SQL must be a string');
  }
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

function assertApprovedMigrationChecksum(filename, sql, checksumManifest = APPROVED_MIGRATION_CHECKSUMS) {
  const expected = checksumManifest[filename];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Migration ' + filename + ' has no valid approved SHA-256 checksum');
  }
  const actual = getMigrationChecksum(sql);
  if (actual !== expected) {
    throw new Error('Migration checksum mismatch for ' + filename + ': source SQL differs from the reviewed baseline');
  }
  return actual;
}

function listMigrationFiles(directory, fsApi = fs, approvedFiles = APPROVED_MIGRATION_FILES) {
  if (!Array.isArray(approvedFiles) ||
      new Set(approvedFiles).size !== approvedFiles.length ||
      approvedFiles.some(name => typeof name !== 'string' || !/^\d+_[a-z0-9_-]+\.sql$/i.test(name))) {
    throw new TypeError('Approved migration files must be a unique array of numbered SQL filenames');
  }

  const actual = fsApi.readdirSync(directory)
    .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  const expected = [...approvedFiles].sort((a, b) => a.localeCompare(b, 'en'));
  const missing = expected.filter(name => !actual.includes(name));
  const unexpected = actual.filter(name => !expected.includes(name));

  if (missing.length || unexpected.length) {
    throw new Error(
      'Migration inventory mismatch. Missing approved files: ' + (missing.join(', ') || 'none') +
      '; unexpected SQL files: ' + (unexpected.join(', ') || 'none')
    );
  }

  return [...approvedFiles];
}

function extractMigrationBody(sql, filename) {
  const start = sql.match(/^\s*(?:--[^\r\n]*(?:\r?\n|$)\s*)*BEGIN\s*;/i);
  const end = /\bCOMMIT\s*;\s*$/i;
  if (!start || !end.test(sql)) {
    throw new Error('Migration ' + filename + ' must begin with BEGIN and end with COMMIT');
  }
  const body = sql.slice(start[0].length).replace(end, '').trim();
  if (!body) throw new Error('Migration ' + filename + ' has an empty body');
  return body;
}

function createMigrationRunner({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  logger = console,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  return {
    async run() {
      const client = await pool.connect();
      let lockAcquired = false;
      const applied = [];
      const skipped = [];
      const legacyChecksumRows = [];

      try {
        const lock = await client.query(
          'SELECT pg_try_advisory_lock($1, $2) AS locked',
          [LOCK_KEY_1, LOCK_KEY_2]
        );
        lockAcquired = lock.rows[0]?.locked === true;
        if (!lockAcquired) throw new Error('Another migration runner is already active');

        const ledgerTable = await client.query(
          "SELECT to_regclass('public.schema_migrations') AS table_name"
        );
        if (!ledgerTable.rows[0]?.table_name) {
          // A genuinely fresh database has no history to reconcile. Create the
          // ledger with checksum support before applying the first migration.
          await client.query(
            'CREATE TABLE schema_migrations (' +
            'version TEXT PRIMARY KEY, description TEXT NOT NULL, ' +
            'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)'
          );
        } else {
          const checksumColumn = await client.query(
            "SELECT 1 FROM information_schema.columns " +
            "WHERE table_schema = 'public' AND table_name = 'schema_migrations' " +
            "AND column_name = 'checksum'"
          );
          if (checksumColumn.rowCount !== 1) {
            throw new Error(
              'Existing migration ledger has no checksum column; reviewed reconciliation is required before any schema change'
            );
          }
        }

        const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
        const knownVersions = new Set(files.map(filename => filename.replace(/\.sql$/i, '')));
        const ledger = await client.query(
          'SELECT version, checksum FROM schema_migrations ORDER BY version'
        );
        const legacySkipped = [];
        const unrecognizedLedgerRows = [];
        for (const row of ledger.rows) {
          if (knownVersions.has(row.version)) continue;
          const schemaCheck = LEGACY_LEDGER_SCHEMA_CHECKS[row.version];
          if (!schemaCheck) {
            unrecognizedLedgerRows.push(row.version);
            continue;
          }
          if (row.checksum != null) {
            throw new Error(
              'Legacy migration ledger entry has an unexpected checksum; refusing automatic reconciliation: ' +
              row.version
            );
          }
          const verification = await client.query(schemaCheck);
          if (verification.rowCount !== 1 || verification.rows[0]?.verified !== true) {
            throw new Error(
              'Legacy migration schema verification failed; no migration SQL was run: ' + row.version
            );
          }
          legacySkipped.push(row.version);
        }
        if (unrecognizedLedgerRows.length) {
          throw new Error(
            'Unreconciled migration ledger entries block all migrations: ' +
            unrecognizedLedgerRows.join(', ')
          );
        }

        for (const filename of files) {
          const version = filename.replace(/\.sql$/i, '');
          const sql = fsApi.readFileSync(path.join(migrationsDir, filename), 'utf8');
          const checksum = assertApprovedMigrationChecksum(filename, sql, approvedMigrationChecksums);
          const existing = await client.query(
            'SELECT version, checksum FROM schema_migrations WHERE version = $1',
            [version]
          );

          if (existing.rowCount > 0) {
            const recorded = existing.rows[0].checksum;
            if (recorded === null) {
              legacyChecksumRows.push(version);
              throw new Error(
                'Legacy migration has no recorded checksum and requires schema reconciliation before continuing: ' +
                version
              );
            } else if (typeof recorded !== 'string' || recorded !== checksum) {
              throw new Error('Migration checksum mismatch for ' + version + ': database ledger differs from reviewed SQL');
            }
            skipped.push(version);
            continue;
          }

          const body = extractMigrationBody(sql, filename);
          try {
            await client.query('BEGIN');
            await client.query(body);
            await client.query(
              'UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL',
              [version, checksum]
            );
            await client.query(
              'INSERT INTO schema_migrations(version, description, checksum) ' +
              'VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING',
              [version, 'Applied migration file ' + filename, checksum]
            );
            const recorded = await client.query(
              'SELECT checksum FROM schema_migrations WHERE version = $1',
              [version]
            );
            if (recorded.rowCount !== 1 || recorded.rows[0].checksum !== checksum) {
              throw new Error('Migration ledger checksum was not committed consistently for ' + version);
            }
            await client.query('COMMIT');
            applied.push(version);
            logger.log('Migration applied: ' + version);
          } catch (error) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw new Error('Migration ' + version + ' failed: ' + error.message, { cause: error });
          }
        }

        return { applied, skipped, legacySkipped, legacyChecksumRows };
      } finally {
        if (lockAcquired) {
          try {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_KEY_1, LOCK_KEY_2]);
          } catch (error) {
            logger.error('Could not release migration advisory lock:', error.message);
          }
        }
        client.release();
      }
    }
  };
}

function parseDatabaseTarget(value, name) {
  if (!value) throw new Error(name + ' is required. Refusing migration.');
  let url;
  try { url = new URL(value); }
  catch { throw new Error(name + ' is invalid. Refusing migration.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(name + ' must use PostgreSQL. Refusing migration.');
  }
  return {
    host: url.hostname.toLowerCase(),
    database: url.pathname.replace(/^\//, ''),
    username: decodeURIComponent(url.username)
  };
}

function validateMigrationTargets(env = process.env) {
  const app = parseDatabaseTarget(env.STAGING_DATABASE_URL, 'STAGING_DATABASE_URL');
  const owner = parseDatabaseTarget(env.STAGING_OWNER_DATABASE_URL, 'STAGING_OWNER_DATABASE_URL');
  const production = parseDatabaseTarget(env.DATABASE_URL, 'DATABASE_URL');

  if (app.host !== owner.host || app.database !== owner.database) {
    throw new Error('Staging application and owner connections must target the same endpoint and database.');
  }
  if (owner.username !== 'neondb_owner') {
    throw new Error('Staging migration connection must use neondb_owner.');
  }
  if (app.host === production.host && app.database === production.database) {
    throw new Error('Staging target matches DATABASE_URL. Refusing migration.');
  }
  return { stagingOwnerUrl: env.STAGING_OWNER_DATABASE_URL };
}

function createMigrationPoolOptions(env = process.env) {
  const { stagingOwnerUrl } = validateMigrationTargets(env);
  return {
    connectionString: stripPostgresSslConnectionStringOptions(stagingOwnerUrl),
    ssl: getPostgresSslConfig(env),
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  };
}

async function main() {
  const { Pool } = require('pg');
  const pool = new Pool(createMigrationPoolOptions());
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS role');
    if (identity.rows[0]?.db !== 'neondb' || identity.rows[0]?.role !== 'neondb_owner') {
      throw new Error('Refusing migration: expected neondb and neondb_owner.');
    }
    console.log('Verified staging database and owner role.');
    const result = await createMigrationRunner({ pool }).run();
    console.log('Database migrations complete:', JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('DATABASE MIGRATION FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  LEGACY_LEDGER_SCHEMA_CHECKS,
  assertApprovedMigrationChecksum,
  createMigrationPoolOptions,
  createMigrationRunner,
  extractMigrationBody,
  getMigrationChecksum,
  listMigrationFiles,
  validateMigrationTargets
};
'::text))'),('project_ai_jobs','PRIMARY KEY (id)'),('project_ai_jobs','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_ai_jobs','UNIQUE (project_id, spec_version, job_type)'),('project_ai_job_attempts','PRIMARY KEY (id)'),('project_ai_job_attempts','FOREIGN KEY (job_id) REFERENCES project_ai_jobs(id) ON DELETE CASCADE'),('project_ai_job_attempts','UNIQUE (job_id, attempt_no)'),('project_build_approvals','PRIMARY KEY (id)'),('project_build_approvals','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_build_approvals','FOREIGN KEY (design_job_id) REFERENCES project_ai_jobs(id) ON DELETE CASCADE'),('project_build_approvals','UNIQUE (project_id, spec_version, design_job_id)'),('project_release_candidates','PRIMARY KEY (id)'),('project_release_candidates','FOREIGN KEY (project_id) REFERENCES client_projects(id) ON DELETE CASCADE'),('project_release_candidates','FOREIGN KEY (design_job_id) REFERENCES project_ai_jobs(id)'),('project_release_candidates','CHECK ((artifact_sha256 ~ ''^[a-f0-9]{64}
  '008_customer_bot_transport_mode': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='transport_mode' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '''polling''%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_transport_mode_check' AND contype='c' AND pg_get_constraintdef(oid)='CHECK ((transport_mode = ANY (ARRAY[''polling''::text, ''webhook''::text])))') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_active_transport_idx' AND indexdef='CREATE INDEX telegram_bots_active_transport_idx ON public.telegram_bots USING btree (transport_mode, id) WHERE (active = true)')) AS verified",
  '009_customer_inbox_lease_owner': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='bot_inbound_updates' AND column_name='locked_by' AND udt_name='text' AND is_nullable='YES') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='bot_inbound_updates_processing_owner_idx' AND indexdef LIKE 'CREATE INDEX bot_inbound_updates_processing_owner_idx ON public.bot_inbound_updates USING btree (locked_by, locked_at) WHERE (state = %'))) AS verified",
  '010_customer_webhook_processor': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='webhook_processor' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '%node%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_webhook_processor_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE 'CHECK ((webhook_processor = ANY (ARRAY[%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_webhook_processor_idx' AND indexdef LIKE 'CREATE INDEX telegram_bots_webhook_processor_idx ON public.telegram_bots USING btree (webhook_processor)')) AS verified",
  '20261122_cloudflare_customer_queue_outbox': "SELECT (to_regclass('public.cloudflare_customer_queue_outbox') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM (VALUES ('job_id','int8','NO'),('bot_id','int8','NO'),('update_id','int8','NO'),('state','text','NO'),('attempts','int4','NO'),('available_at','timestamptz','NO'),('locked_by','text','YES'),('locked_at','timestamptz','YES'),('published_at','timestamptz','YES'),('last_error','text','YES'),('created_at','timestamptz','NO')) e(column_name,udt_name,is_nullable) LEFT JOIN information_schema.columns c ON c.table_schema='public' AND c.table_name='cloudflare_customer_queue_outbox' AND c.column_name=e.column_name WHERE c.column_name IS NULL OR c.udt_name<>e.udt_name OR c.is_nullable<>e.is_nullable) AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND contype='f' AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (bot_id) REFERENCES telegram_bots(id)%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND contype='f' AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (job_id) REFERENCES platform_jobs(id)%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_outbox_dispatch_idx' AND indexdef LIKE 'CREATE INDEX cloudflare_customer_outbox_dispatch_idx ON public.cloudflare_customer_queue_outbox USING btree (state, available_at, created_at)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_job_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_job_id_key ON public.cloudflare_customer_queue_outbox USING btree (job_id)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_bot_id_update_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_bot_id_update_id_key ON public.cloudflare_customer_queue_outbox USING btree (bot_id, update_id)')) AS verified",
  '20261123_cancel_non_cloudflare_outbox': "SELECT (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_state_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE '%cancelled%') AND NOT EXISTS (SELECT 1 FROM public.cloudflare_customer_queue_outbox AS outbox JOIN public.telegram_bots AS bot ON bot.id = outbox.bot_id WHERE bot.webhook_processor = 'node' AND outbox.state IN ('pending','publishing'))) AS verified"
});

function getMigrationChecksum(sql) {
  if (typeof sql !== 'string') {
    throw new TypeError('Migration SQL must be a string');
  }
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

function assertApprovedMigrationChecksum(filename, sql, checksumManifest = APPROVED_MIGRATION_CHECKSUMS) {
  const expected = checksumManifest[filename];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Migration ' + filename + ' has no valid approved SHA-256 checksum');
  }
  const actual = getMigrationChecksum(sql);
  if (actual !== expected) {
    throw new Error('Migration checksum mismatch for ' + filename + ': source SQL differs from the reviewed baseline');
  }
  return actual;
}

function listMigrationFiles(directory, fsApi = fs, approvedFiles = APPROVED_MIGRATION_FILES) {
  if (!Array.isArray(approvedFiles) ||
      new Set(approvedFiles).size !== approvedFiles.length ||
      approvedFiles.some(name => typeof name !== 'string' || !/^\d+_[a-z0-9_-]+\.sql$/i.test(name))) {
    throw new TypeError('Approved migration files must be a unique array of numbered SQL filenames');
  }

  const actual = fsApi.readdirSync(directory)
    .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  const expected = [...approvedFiles].sort((a, b) => a.localeCompare(b, 'en'));
  const missing = expected.filter(name => !actual.includes(name));
  const unexpected = actual.filter(name => !expected.includes(name));

  if (missing.length || unexpected.length) {
    throw new Error(
      'Migration inventory mismatch. Missing approved files: ' + (missing.join(', ') || 'none') +
      '; unexpected SQL files: ' + (unexpected.join(', ') || 'none')
    );
  }

  return [...approvedFiles];
}

function extractMigrationBody(sql, filename) {
  const start = sql.match(/^\s*(?:--[^\r\n]*(?:\r?\n|$)\s*)*BEGIN\s*;/i);
  const end = /\bCOMMIT\s*;\s*$/i;
  if (!start || !end.test(sql)) {
    throw new Error('Migration ' + filename + ' must begin with BEGIN and end with COMMIT');
  }
  const body = sql.slice(start[0].length).replace(end, '').trim();
  if (!body) throw new Error('Migration ' + filename + ' has an empty body');
  return body;
}

function createMigrationRunner({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  logger = console,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  return {
    async run() {
      const client = await pool.connect();
      let lockAcquired = false;
      const applied = [];
      const skipped = [];
      const legacyChecksumRows = [];

      try {
        const lock = await client.query(
          'SELECT pg_try_advisory_lock($1, $2) AS locked',
          [LOCK_KEY_1, LOCK_KEY_2]
        );
        lockAcquired = lock.rows[0]?.locked === true;
        if (!lockAcquired) throw new Error('Another migration runner is already active');

        const ledgerTable = await client.query(
          "SELECT to_regclass('public.schema_migrations') AS table_name"
        );
        if (!ledgerTable.rows[0]?.table_name) {
          // A genuinely fresh database has no history to reconcile. Create the
          // ledger with checksum support before applying the first migration.
          await client.query(
            'CREATE TABLE schema_migrations (' +
            'version TEXT PRIMARY KEY, description TEXT NOT NULL, ' +
            'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)'
          );
        } else {
          const checksumColumn = await client.query(
            "SELECT 1 FROM information_schema.columns " +
            "WHERE table_schema = 'public' AND table_name = 'schema_migrations' " +
            "AND column_name = 'checksum'"
          );
          if (checksumColumn.rowCount !== 1) {
            throw new Error(
              'Existing migration ledger has no checksum column; reviewed reconciliation is required before any schema change'
            );
          }
        }

        const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
        const knownVersions = new Set(files.map(filename => filename.replace(/\.sql$/i, '')));
        const ledger = await client.query(
          'SELECT version, checksum FROM schema_migrations ORDER BY version'
        );
        const legacySkipped = [];
        const unrecognizedLedgerRows = [];
        for (const row of ledger.rows) {
          if (knownVersions.has(row.version)) continue;
          const schemaCheck = LEGACY_LEDGER_SCHEMA_CHECKS[row.version];
          if (!schemaCheck) {
            unrecognizedLedgerRows.push(row.version);
            continue;
          }
          if (row.checksum != null) {
            throw new Error(
              'Legacy migration ledger entry has an unexpected checksum; refusing automatic reconciliation: ' +
              row.version
            );
          }
          const verification = await client.query(schemaCheck);
          if (verification.rowCount !== 1 || verification.rows[0]?.verified !== true) {
            throw new Error(
              'Legacy migration schema verification failed; no migration SQL was run: ' + row.version
            );
          }
          legacySkipped.push(row.version);
        }
        if (unrecognizedLedgerRows.length) {
          throw new Error(
            'Unreconciled migration ledger entries block all migrations: ' +
            unrecognizedLedgerRows.join(', ')
          );
        }

        for (const filename of files) {
          const version = filename.replace(/\.sql$/i, '');
          const sql = fsApi.readFileSync(path.join(migrationsDir, filename), 'utf8');
          const checksum = assertApprovedMigrationChecksum(filename, sql, approvedMigrationChecksums);
          const existing = await client.query(
            'SELECT version, checksum FROM schema_migrations WHERE version = $1',
            [version]
          );

          if (existing.rowCount > 0) {
            const recorded = existing.rows[0].checksum;
            if (recorded === null) {
              legacyChecksumRows.push(version);
              throw new Error(
                'Legacy migration has no recorded checksum and requires schema reconciliation before continuing: ' +
                version
              );
            } else if (typeof recorded !== 'string' || recorded !== checksum) {
              throw new Error('Migration checksum mismatch for ' + version + ': database ledger differs from reviewed SQL');
            }
            skipped.push(version);
            continue;
          }

          const body = extractMigrationBody(sql, filename);
          try {
            await client.query('BEGIN');
            await client.query(body);
            await client.query(
              'UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL',
              [version, checksum]
            );
            await client.query(
              'INSERT INTO schema_migrations(version, description, checksum) ' +
              'VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING',
              [version, 'Applied migration file ' + filename, checksum]
            );
            const recorded = await client.query(
              'SELECT checksum FROM schema_migrations WHERE version = $1',
              [version]
            );
            if (recorded.rowCount !== 1 || recorded.rows[0].checksum !== checksum) {
              throw new Error('Migration ledger checksum was not committed consistently for ' + version);
            }
            await client.query('COMMIT');
            applied.push(version);
            logger.log('Migration applied: ' + version);
          } catch (error) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw new Error('Migration ' + version + ' failed: ' + error.message, { cause: error });
          }
        }

        return { applied, skipped, legacySkipped, legacyChecksumRows };
      } finally {
        if (lockAcquired) {
          try {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_KEY_1, LOCK_KEY_2]);
          } catch (error) {
            logger.error('Could not release migration advisory lock:', error.message);
          }
        }
        client.release();
      }
    }
  };
}

function parseDatabaseTarget(value, name) {
  if (!value) throw new Error(name + ' is required. Refusing migration.');
  let url;
  try { url = new URL(value); }
  catch { throw new Error(name + ' is invalid. Refusing migration.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(name + ' must use PostgreSQL. Refusing migration.');
  }
  return {
    host: url.hostname.toLowerCase(),
    database: url.pathname.replace(/^\//, ''),
    username: decodeURIComponent(url.username)
  };
}

function validateMigrationTargets(env = process.env) {
  const app = parseDatabaseTarget(env.STAGING_DATABASE_URL, 'STAGING_DATABASE_URL');
  const owner = parseDatabaseTarget(env.STAGING_OWNER_DATABASE_URL, 'STAGING_OWNER_DATABASE_URL');
  const production = parseDatabaseTarget(env.DATABASE_URL, 'DATABASE_URL');

  if (app.host !== owner.host || app.database !== owner.database) {
    throw new Error('Staging application and owner connections must target the same endpoint and database.');
  }
  if (owner.username !== 'neondb_owner') {
    throw new Error('Staging migration connection must use neondb_owner.');
  }
  if (app.host === production.host && app.database === production.database) {
    throw new Error('Staging target matches DATABASE_URL. Refusing migration.');
  }
  return { stagingOwnerUrl: env.STAGING_OWNER_DATABASE_URL };
}

function createMigrationPoolOptions(env = process.env) {
  const { stagingOwnerUrl } = validateMigrationTargets(env);
  return {
    connectionString: stripPostgresSslConnectionStringOptions(stagingOwnerUrl),
    ssl: getPostgresSslConfig(env),
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  };
}

async function main() {
  const { Pool } = require('pg');
  const pool = new Pool(createMigrationPoolOptions());
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS role');
    if (identity.rows[0]?.db !== 'neondb' || identity.rows[0]?.role !== 'neondb_owner') {
      throw new Error('Refusing migration: expected neondb and neondb_owner.');
    }
    console.log('Verified staging database and owner role.');
    const result = await createMigrationRunner({ pool }).run();
    console.log('Database migrations complete:', JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('DATABASE MIGRATION FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  LEGACY_LEDGER_SCHEMA_CHECKS,
  assertApprovedMigrationChecksum,
  createMigrationPoolOptions,
  createMigrationRunner,
  extractMigrationBody,
  getMigrationChecksum,
  listMigrationFiles,
  validateMigrationTargets
};
'::text))'),('project_release_candidates','CHECK ((artifact_bytes > 0))'),('project_release_candidates','CHECK ((status = ANY (ARRAY[''awaiting_customer''::text, ''awaiting_manager''::text, ''approved''::text, ''rejected''::text])))'),('project_release_candidates','UNIQUE (project_id, release_version)'),('project_release_approvals','PRIMARY KEY (id)'),('project_release_approvals','FOREIGN KEY (release_id) REFERENCES project_release_candidates(id) ON DELETE CASCADE'),('project_release_approvals','CHECK ((approver_role = ANY (ARRAY[''customer''::text, ''manager''::text])))'),('project_release_approvals','CHECK ((decision = ANY (ARRAY[''approved''::text, ''rejected''::text])))'),('project_release_approvals','UNIQUE (release_id, approver_role)'),('project_deployment_authorizations','PRIMARY KEY (id)'),('project_deployment_authorizations','UNIQUE (release_id)'),('project_deployment_authorizations','FOREIGN KEY (release_id) REFERENCES project_release_candidates(id) ON DELETE CASCADE'),('project_deployment_authorizations','CHECK ((status = ''authorized''::text))'),('project_deployment_authorizations','CHECK ((authorization_sha256 ~ ''^[a-f0-9]{64}
  '008_customer_bot_transport_mode': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='transport_mode' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '%polling%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_transport_mode_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE 'CHECK ((transport_mode = ANY (ARRAY[%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_active_transport_idx' AND indexdef LIKE 'CREATE INDEX telegram_bots_active_transport_idx ON public.telegram_bots USING btree (active, transport_mode)')) AS verified",
  '009_customer_inbox_lease_owner': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='bot_inbound_updates' AND column_name='locked_by' AND udt_name='text' AND is_nullable='YES') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='bot_inbound_updates_processing_owner_idx' AND indexdef LIKE 'CREATE INDEX bot_inbound_updates_processing_owner_idx ON public.bot_inbound_updates USING btree (locked_by, locked_at) WHERE (state = %'))) AS verified",
  '010_customer_webhook_processor': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='webhook_processor' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '%node%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_webhook_processor_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE 'CHECK ((webhook_processor = ANY (ARRAY[%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_webhook_processor_idx' AND indexdef LIKE 'CREATE INDEX telegram_bots_webhook_processor_idx ON public.telegram_bots USING btree (webhook_processor)')) AS verified",
  '20261122_cloudflare_customer_queue_outbox': "SELECT (to_regclass('public.cloudflare_customer_queue_outbox') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM (VALUES ('job_id','int8','NO'),('bot_id','int8','NO'),('update_id','int8','NO'),('state','text','NO'),('attempts','int4','NO'),('available_at','timestamptz','NO'),('locked_by','text','YES'),('locked_at','timestamptz','YES'),('published_at','timestamptz','YES'),('last_error','text','YES'),('created_at','timestamptz','NO')) e(column_name,udt_name,is_nullable) LEFT JOIN information_schema.columns c ON c.table_schema='public' AND c.table_name='cloudflare_customer_queue_outbox' AND c.column_name=e.column_name WHERE c.column_name IS NULL OR c.udt_name<>e.udt_name OR c.is_nullable<>e.is_nullable) AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND contype='f' AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (bot_id) REFERENCES telegram_bots(id)%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND contype='f' AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (job_id) REFERENCES platform_jobs(id)%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_outbox_dispatch_idx' AND indexdef LIKE 'CREATE INDEX cloudflare_customer_outbox_dispatch_idx ON public.cloudflare_customer_queue_outbox USING btree (state, available_at, created_at)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_job_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_job_id_key ON public.cloudflare_customer_queue_outbox USING btree (job_id)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_bot_id_update_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_bot_id_update_id_key ON public.cloudflare_customer_queue_outbox USING btree (bot_id, update_id)')) AS verified",
  '20261123_cancel_non_cloudflare_outbox': "SELECT (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_state_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE '%cancelled%') AND NOT EXISTS (SELECT 1 FROM public.cloudflare_customer_queue_outbox AS outbox JOIN public.telegram_bots AS bot ON bot.id = outbox.bot_id WHERE bot.webhook_processor = 'node' AND outbox.state IN ('pending','publishing'))) AS verified"
});

function getMigrationChecksum(sql) {
  if (typeof sql !== 'string') {
    throw new TypeError('Migration SQL must be a string');
  }
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

function assertApprovedMigrationChecksum(filename, sql, checksumManifest = APPROVED_MIGRATION_CHECKSUMS) {
  const expected = checksumManifest[filename];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Migration ' + filename + ' has no valid approved SHA-256 checksum');
  }
  const actual = getMigrationChecksum(sql);
  if (actual !== expected) {
    throw new Error('Migration checksum mismatch for ' + filename + ': source SQL differs from the reviewed baseline');
  }
  return actual;
}

function listMigrationFiles(directory, fsApi = fs, approvedFiles = APPROVED_MIGRATION_FILES) {
  if (!Array.isArray(approvedFiles) ||
      new Set(approvedFiles).size !== approvedFiles.length ||
      approvedFiles.some(name => typeof name !== 'string' || !/^\d+_[a-z0-9_-]+\.sql$/i.test(name))) {
    throw new TypeError('Approved migration files must be a unique array of numbered SQL filenames');
  }

  const actual = fsApi.readdirSync(directory)
    .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  const expected = [...approvedFiles].sort((a, b) => a.localeCompare(b, 'en'));
  const missing = expected.filter(name => !actual.includes(name));
  const unexpected = actual.filter(name => !expected.includes(name));

  if (missing.length || unexpected.length) {
    throw new Error(
      'Migration inventory mismatch. Missing approved files: ' + (missing.join(', ') || 'none') +
      '; unexpected SQL files: ' + (unexpected.join(', ') || 'none')
    );
  }

  return [...approvedFiles];
}

function extractMigrationBody(sql, filename) {
  const start = sql.match(/^\s*(?:--[^\r\n]*(?:\r?\n|$)\s*)*BEGIN\s*;/i);
  const end = /\bCOMMIT\s*;\s*$/i;
  if (!start || !end.test(sql)) {
    throw new Error('Migration ' + filename + ' must begin with BEGIN and end with COMMIT');
  }
  const body = sql.slice(start[0].length).replace(end, '').trim();
  if (!body) throw new Error('Migration ' + filename + ' has an empty body');
  return body;
}

function createMigrationRunner({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  logger = console,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  return {
    async run() {
      const client = await pool.connect();
      let lockAcquired = false;
      const applied = [];
      const skipped = [];
      const legacyChecksumRows = [];

      try {
        const lock = await client.query(
          'SELECT pg_try_advisory_lock($1, $2) AS locked',
          [LOCK_KEY_1, LOCK_KEY_2]
        );
        lockAcquired = lock.rows[0]?.locked === true;
        if (!lockAcquired) throw new Error('Another migration runner is already active');

        const ledgerTable = await client.query(
          "SELECT to_regclass('public.schema_migrations') AS table_name"
        );
        if (!ledgerTable.rows[0]?.table_name) {
          // A genuinely fresh database has no history to reconcile. Create the
          // ledger with checksum support before applying the first migration.
          await client.query(
            'CREATE TABLE schema_migrations (' +
            'version TEXT PRIMARY KEY, description TEXT NOT NULL, ' +
            'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)'
          );
        } else {
          const checksumColumn = await client.query(
            "SELECT 1 FROM information_schema.columns " +
            "WHERE table_schema = 'public' AND table_name = 'schema_migrations' " +
            "AND column_name = 'checksum'"
          );
          if (checksumColumn.rowCount !== 1) {
            throw new Error(
              'Existing migration ledger has no checksum column; reviewed reconciliation is required before any schema change'
            );
          }
        }

        const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
        const knownVersions = new Set(files.map(filename => filename.replace(/\.sql$/i, '')));
        const ledger = await client.query(
          'SELECT version, checksum FROM schema_migrations ORDER BY version'
        );
        const legacySkipped = [];
        const unrecognizedLedgerRows = [];
        for (const row of ledger.rows) {
          if (knownVersions.has(row.version)) continue;
          const schemaCheck = LEGACY_LEDGER_SCHEMA_CHECKS[row.version];
          if (!schemaCheck) {
            unrecognizedLedgerRows.push(row.version);
            continue;
          }
          if (row.checksum != null) {
            throw new Error(
              'Legacy migration ledger entry has an unexpected checksum; refusing automatic reconciliation: ' +
              row.version
            );
          }
          const verification = await client.query(schemaCheck);
          if (verification.rowCount !== 1 || verification.rows[0]?.verified !== true) {
            throw new Error(
              'Legacy migration schema verification failed; no migration SQL was run: ' + row.version
            );
          }
          legacySkipped.push(row.version);
        }
        if (unrecognizedLedgerRows.length) {
          throw new Error(
            'Unreconciled migration ledger entries block all migrations: ' +
            unrecognizedLedgerRows.join(', ')
          );
        }

        for (const filename of files) {
          const version = filename.replace(/\.sql$/i, '');
          const sql = fsApi.readFileSync(path.join(migrationsDir, filename), 'utf8');
          const checksum = assertApprovedMigrationChecksum(filename, sql, approvedMigrationChecksums);
          const existing = await client.query(
            'SELECT version, checksum FROM schema_migrations WHERE version = $1',
            [version]
          );

          if (existing.rowCount > 0) {
            const recorded = existing.rows[0].checksum;
            if (recorded === null) {
              legacyChecksumRows.push(version);
              throw new Error(
                'Legacy migration has no recorded checksum and requires schema reconciliation before continuing: ' +
                version
              );
            } else if (typeof recorded !== 'string' || recorded !== checksum) {
              throw new Error('Migration checksum mismatch for ' + version + ': database ledger differs from reviewed SQL');
            }
            skipped.push(version);
            continue;
          }

          const body = extractMigrationBody(sql, filename);
          try {
            await client.query('BEGIN');
            await client.query(body);
            await client.query(
              'UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL',
              [version, checksum]
            );
            await client.query(
              'INSERT INTO schema_migrations(version, description, checksum) ' +
              'VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING',
              [version, 'Applied migration file ' + filename, checksum]
            );
            const recorded = await client.query(
              'SELECT checksum FROM schema_migrations WHERE version = $1',
              [version]
            );
            if (recorded.rowCount !== 1 || recorded.rows[0].checksum !== checksum) {
              throw new Error('Migration ledger checksum was not committed consistently for ' + version);
            }
            await client.query('COMMIT');
            applied.push(version);
            logger.log('Migration applied: ' + version);
          } catch (error) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw new Error('Migration ' + version + ' failed: ' + error.message, { cause: error });
          }
        }

        return { applied, skipped, legacySkipped, legacyChecksumRows };
      } finally {
        if (lockAcquired) {
          try {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_KEY_1, LOCK_KEY_2]);
          } catch (error) {
            logger.error('Could not release migration advisory lock:', error.message);
          }
        }
        client.release();
      }
    }
  };
}

function parseDatabaseTarget(value, name) {
  if (!value) throw new Error(name + ' is required. Refusing migration.');
  let url;
  try { url = new URL(value); }
  catch { throw new Error(name + ' is invalid. Refusing migration.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(name + ' must use PostgreSQL. Refusing migration.');
  }
  return {
    host: url.hostname.toLowerCase(),
    database: url.pathname.replace(/^\//, ''),
    username: decodeURIComponent(url.username)
  };
}

function validateMigrationTargets(env = process.env) {
  const app = parseDatabaseTarget(env.STAGING_DATABASE_URL, 'STAGING_DATABASE_URL');
  const owner = parseDatabaseTarget(env.STAGING_OWNER_DATABASE_URL, 'STAGING_OWNER_DATABASE_URL');
  const production = parseDatabaseTarget(env.DATABASE_URL, 'DATABASE_URL');

  if (app.host !== owner.host || app.database !== owner.database) {
    throw new Error('Staging application and owner connections must target the same endpoint and database.');
  }
  if (owner.username !== 'neondb_owner') {
    throw new Error('Staging migration connection must use neondb_owner.');
  }
  if (app.host === production.host && app.database === production.database) {
    throw new Error('Staging target matches DATABASE_URL. Refusing migration.');
  }
  return { stagingOwnerUrl: env.STAGING_OWNER_DATABASE_URL };
}

function createMigrationPoolOptions(env = process.env) {
  const { stagingOwnerUrl } = validateMigrationTargets(env);
  return {
    connectionString: stripPostgresSslConnectionStringOptions(stagingOwnerUrl),
    ssl: getPostgresSslConfig(env),
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  };
}

async function main() {
  const { Pool } = require('pg');
  const pool = new Pool(createMigrationPoolOptions());
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS role');
    if (identity.rows[0]?.db !== 'neondb' || identity.rows[0]?.role !== 'neondb_owner') {
      throw new Error('Refusing migration: expected neondb and neondb_owner.');
    }
    console.log('Verified staging database and owner role.');
    const result = await createMigrationRunner({ pool }).run();
    console.log('Database migrations complete:', JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('DATABASE MIGRATION FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  LEGACY_LEDGER_SCHEMA_CHECKS,
  assertApprovedMigrationChecksum,
  createMigrationPoolOptions,
  createMigrationRunner,
  extractMigrationBody,
  getMigrationChecksum,
  listMigrationFiles,
  validateMigrationTargets
};
'::text))'),('schema_migrations','PRIMARY KEY (version)')) e(table_name,definition)\n  WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.'||e.table_name) AND c.contype IN ('p','u','f','c') AND pg_get_constraintdef(c.oid)=e.definition)\n )\n AND NOT EXISTS (\n  SELECT 1 FROM (VALUES ('telegram_bots','telegram_bots_pkey','CREATE UNIQUE INDEX telegram_bots_pkey ON public.telegram_bots USING btree (id)'),('telegram_bots','telegram_bots_token_fingerprint_idx','CREATE UNIQUE INDEX telegram_bots_token_fingerprint_idx ON public.telegram_bots USING btree (token_fingerprint) WHERE (token_fingerprint IS NOT NULL)'),('clients','clients_pkey','CREATE UNIQUE INDEX clients_pkey ON public.clients USING btree (id)'),('clients','clients_telegram_user_id_key','CREATE UNIQUE INDEX clients_telegram_user_id_key ON public.clients USING btree (telegram_user_id)'),('client_projects','client_projects_pkey','CREATE UNIQUE INDEX client_projects_pkey ON public.client_projects USING btree (id)'),('client_projects','client_projects_client_idx','CREATE INDEX client_projects_client_idx ON public.client_projects USING btree (client_id, created_at DESC)'),('client_conversations','client_conversations_pkey','CREATE UNIQUE INDEX client_conversations_pkey ON public.client_conversations USING btree (id)'),('client_conversations','client_conversations_project_idx','CREATE INDEX client_conversations_project_idx ON public.client_conversations USING btree (project_id, created_at)'),('project_specs','project_specs_pkey','CREATE UNIQUE INDEX project_specs_pkey ON public.project_specs USING btree (id)'),('project_specs','project_specs_project_id_version_key','CREATE UNIQUE INDEX project_specs_project_id_version_key ON public.project_specs USING btree (project_id, version)'),('project_events','project_events_pkey','CREATE UNIQUE INDEX project_events_pkey ON public.project_events USING btree (id)'),('project_events','project_events_project_idx','CREATE INDEX project_events_project_idx ON public.project_events USING btree (project_id, created_at DESC)'),('client_intake_sessions','client_intake_sessions_pkey','CREATE UNIQUE INDEX client_intake_sessions_pkey ON public.client_intake_sessions USING btree (telegram_user_id)'),('project_secrets','project_secrets_pkey','CREATE UNIQUE INDEX project_secrets_pkey ON public.project_secrets USING btree (id)'),('project_secrets','project_secrets_project_id_env_name_key','CREATE UNIQUE INDEX project_secrets_project_id_env_name_key ON public.project_secrets USING btree (project_id, env_name)'),('project_secrets','project_secrets_project_idx','CREATE INDEX project_secrets_project_idx ON public.project_secrets USING btree (project_id)'),('project_ai_jobs','project_ai_jobs_pkey','CREATE UNIQUE INDEX project_ai_jobs_pkey ON public.project_ai_jobs USING btree (id)'),('project_ai_jobs','project_ai_jobs_project_id_spec_version_job_type_key','CREATE UNIQUE INDEX project_ai_jobs_project_id_spec_version_job_type_key ON public.project_ai_jobs USING btree (project_id, spec_version, job_type)'),('project_ai_job_attempts','project_ai_job_attempts_pkey','CREATE UNIQUE INDEX project_ai_job_attempts_pkey ON public.project_ai_job_attempts USING btree (id)'),('project_ai_job_attempts','project_ai_job_attempts_job_id_attempt_no_key','CREATE UNIQUE INDEX project_ai_job_attempts_job_id_attempt_no_key ON public.project_ai_job_attempts USING btree (job_id, attempt_no)'),('project_ai_job_attempts','project_ai_job_attempts_job_idx','CREATE INDEX project_ai_job_attempts_job_idx ON public.project_ai_job_attempts USING btree (job_id, attempt_no DESC)'),('project_build_approvals','project_build_approvals_pkey','CREATE UNIQUE INDEX project_build_approvals_pkey ON public.project_build_approvals USING btree (id)'),('project_build_approvals','project_build_approvals_project_id_spec_version_design_job__key','CREATE UNIQUE INDEX project_build_approvals_project_id_spec_version_design_job__key ON public.project_build_approvals USING btree (project_id, spec_version, design_job_id)'),('project_build_approvals','project_build_approvals_project_idx','CREATE INDEX project_build_approvals_project_idx ON public.project_build_approvals USING btree (project_id, spec_version)'),('project_release_candidates','project_release_candidates_pkey','CREATE UNIQUE INDEX project_release_candidates_pkey ON public.project_release_candidates USING btree (id)'),('project_release_candidates','project_release_candidates_project_id_release_version_key','CREATE UNIQUE INDEX project_release_candidates_project_id_release_version_key ON public.project_release_candidates USING btree (project_id, release_version)'),('project_release_candidates','project_release_project_idx','CREATE INDEX project_release_project_idx ON public.project_release_candidates USING btree (project_id, release_version DESC)'),('project_release_candidates','project_release_one_open_per_project_idx','CREATE UNIQUE INDEX project_release_one_open_per_project_idx ON public.project_release_candidates USING btree (project_id) WHERE (status = ANY (ARRAY[''awaiting_customer''::text, ''awaiting_manager''::text]))'),('project_release_approvals','project_release_approvals_pkey','CREATE UNIQUE INDEX project_release_approvals_pkey ON public.project_release_approvals USING btree (id)'),('project_release_approvals','project_release_approvals_release_id_approver_role_key','CREATE UNIQUE INDEX project_release_approvals_release_id_approver_role_key ON public.project_release_approvals USING btree (release_id, approver_role)'),('project_deployment_authorizations','project_deployment_authorizations_pkey','CREATE UNIQUE INDEX project_deployment_authorizations_pkey ON public.project_deployment_authorizations USING btree (id)'),('project_deployment_authorizations','project_deployment_authorizations_release_id_key','CREATE UNIQUE INDEX project_deployment_authorizations_release_id_key ON public.project_deployment_authorizations USING btree (release_id)'),('schema_migrations','schema_migrations_pkey','CREATE UNIQUE INDEX schema_migrations_pkey ON public.schema_migrations USING btree (version)')) e(table_name,indexname,indexdef)\n  WHERE NOT EXISTS (SELECT 1 FROM pg_indexes i WHERE i.schemaname='public' AND i.tablename=e.table_name AND i.indexname=e.indexname AND i.indexdef=e.indexdef)\n )\n) AS verified",
  '008_customer_bot_transport_mode': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='transport_mode' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '%polling%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_transport_mode_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE 'CHECK ((transport_mode = ANY (ARRAY[%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_active_transport_idx' AND indexdef LIKE 'CREATE INDEX telegram_bots_active_transport_idx ON public.telegram_bots USING btree (active, transport_mode)')) AS verified",
  '009_customer_inbox_lease_owner': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='bot_inbound_updates' AND column_name='locked_by' AND udt_name='text' AND is_nullable='YES') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='bot_inbound_updates_processing_owner_idx' AND indexdef LIKE 'CREATE INDEX bot_inbound_updates_processing_owner_idx ON public.bot_inbound_updates USING btree (locked_by, locked_at) WHERE (state = %'))) AS verified",
  '010_customer_webhook_processor': "SELECT (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='telegram_bots' AND column_name='webhook_processor' AND udt_name='text' AND is_nullable='NO' AND column_default LIKE '%node%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.telegram_bots') AND conname='telegram_bots_webhook_processor_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE 'CHECK ((webhook_processor = ANY (ARRAY[%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='telegram_bots_webhook_processor_idx' AND indexdef LIKE 'CREATE INDEX telegram_bots_webhook_processor_idx ON public.telegram_bots USING btree (webhook_processor)')) AS verified",
  '20261122_cloudflare_customer_queue_outbox': "SELECT (to_regclass('public.cloudflare_customer_queue_outbox') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM (VALUES ('job_id','int8','NO'),('bot_id','int8','NO'),('update_id','int8','NO'),('state','text','NO'),('attempts','int4','NO'),('available_at','timestamptz','NO'),('locked_by','text','YES'),('locked_at','timestamptz','YES'),('published_at','timestamptz','YES'),('last_error','text','YES'),('created_at','timestamptz','NO')) e(column_name,udt_name,is_nullable) LEFT JOIN information_schema.columns c ON c.table_schema='public' AND c.table_name='cloudflare_customer_queue_outbox' AND c.column_name=e.column_name WHERE c.column_name IS NULL OR c.udt_name<>e.udt_name OR c.is_nullable<>e.is_nullable) AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND contype='f' AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (bot_id) REFERENCES telegram_bots(id)%') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND contype='f' AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (job_id) REFERENCES platform_jobs(id)%') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_outbox_dispatch_idx' AND indexdef LIKE 'CREATE INDEX cloudflare_customer_outbox_dispatch_idx ON public.cloudflare_customer_queue_outbox USING btree (state, available_at, created_at)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_job_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_job_id_key ON public.cloudflare_customer_queue_outbox USING btree (job_id)') AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='cloudflare_customer_queue_outbox_bot_id_update_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX cloudflare_customer_queue_outbox_bot_id_update_id_key ON public.cloudflare_customer_queue_outbox USING btree (bot_id, update_id)')) AS verified",
  '20261123_cancel_non_cloudflare_outbox': "SELECT (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.cloudflare_customer_queue_outbox') AND conname='cloudflare_customer_queue_outbox_state_check' AND contype='c' AND pg_get_constraintdef(oid) LIKE '%cancelled%') AND NOT EXISTS (SELECT 1 FROM public.cloudflare_customer_queue_outbox AS outbox JOIN public.telegram_bots AS bot ON bot.id = outbox.bot_id WHERE bot.webhook_processor = 'node' AND outbox.state IN ('pending','publishing'))) AS verified"
});

function getMigrationChecksum(sql) {
  if (typeof sql !== 'string') {
    throw new TypeError('Migration SQL must be a string');
  }
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

function assertApprovedMigrationChecksum(filename, sql, checksumManifest = APPROVED_MIGRATION_CHECKSUMS) {
  const expected = checksumManifest[filename];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Migration ' + filename + ' has no valid approved SHA-256 checksum');
  }
  const actual = getMigrationChecksum(sql);
  if (actual !== expected) {
    throw new Error('Migration checksum mismatch for ' + filename + ': source SQL differs from the reviewed baseline');
  }
  return actual;
}

function listMigrationFiles(directory, fsApi = fs, approvedFiles = APPROVED_MIGRATION_FILES) {
  if (!Array.isArray(approvedFiles) ||
      new Set(approvedFiles).size !== approvedFiles.length ||
      approvedFiles.some(name => typeof name !== 'string' || !/^\d+_[a-z0-9_-]+\.sql$/i.test(name))) {
    throw new TypeError('Approved migration files must be a unique array of numbered SQL filenames');
  }

  const actual = fsApi.readdirSync(directory)
    .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  const expected = [...approvedFiles].sort((a, b) => a.localeCompare(b, 'en'));
  const missing = expected.filter(name => !actual.includes(name));
  const unexpected = actual.filter(name => !expected.includes(name));

  if (missing.length || unexpected.length) {
    throw new Error(
      'Migration inventory mismatch. Missing approved files: ' + (missing.join(', ') || 'none') +
      '; unexpected SQL files: ' + (unexpected.join(', ') || 'none')
    );
  }

  return [...approvedFiles];
}

function extractMigrationBody(sql, filename) {
  const start = sql.match(/^\s*(?:--[^\r\n]*(?:\r?\n|$)\s*)*BEGIN\s*;/i);
  const end = /\bCOMMIT\s*;\s*$/i;
  if (!start || !end.test(sql)) {
    throw new Error('Migration ' + filename + ' must begin with BEGIN and end with COMMIT');
  }
  const body = sql.slice(start[0].length).replace(end, '').trim();
  if (!body) throw new Error('Migration ' + filename + ' has an empty body');
  return body;
}

function createMigrationRunner({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  logger = console,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  return {
    async run() {
      const client = await pool.connect();
      let lockAcquired = false;
      const applied = [];
      const skipped = [];
      const legacyChecksumRows = [];

      try {
        const lock = await client.query(
          'SELECT pg_try_advisory_lock($1, $2) AS locked',
          [LOCK_KEY_1, LOCK_KEY_2]
        );
        lockAcquired = lock.rows[0]?.locked === true;
        if (!lockAcquired) throw new Error('Another migration runner is already active');

        const ledgerTable = await client.query(
          "SELECT to_regclass('public.schema_migrations') AS table_name"
        );
        if (!ledgerTable.rows[0]?.table_name) {
          // A genuinely fresh database has no history to reconcile. Create the
          // ledger with checksum support before applying the first migration.
          await client.query(
            'CREATE TABLE schema_migrations (' +
            'version TEXT PRIMARY KEY, description TEXT NOT NULL, ' +
            'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)'
          );
        } else {
          const checksumColumn = await client.query(
            "SELECT 1 FROM information_schema.columns " +
            "WHERE table_schema = 'public' AND table_name = 'schema_migrations' " +
            "AND column_name = 'checksum'"
          );
          if (checksumColumn.rowCount !== 1) {
            throw new Error(
              'Existing migration ledger has no checksum column; reviewed reconciliation is required before any schema change'
            );
          }
        }

        const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
        const knownVersions = new Set(files.map(filename => filename.replace(/\.sql$/i, '')));
        const ledger = await client.query(
          'SELECT version, checksum FROM schema_migrations ORDER BY version'
        );
        const legacySkipped = [];
        const unrecognizedLedgerRows = [];
        for (const row of ledger.rows) {
          if (knownVersions.has(row.version)) continue;
          const schemaCheck = LEGACY_LEDGER_SCHEMA_CHECKS[row.version];
          if (!schemaCheck) {
            unrecognizedLedgerRows.push(row.version);
            continue;
          }
          if (row.checksum != null) {
            throw new Error(
              'Legacy migration ledger entry has an unexpected checksum; refusing automatic reconciliation: ' +
              row.version
            );
          }
          const verification = await client.query(schemaCheck);
          if (verification.rowCount !== 1 || verification.rows[0]?.verified !== true) {
            throw new Error(
              'Legacy migration schema verification failed; no migration SQL was run: ' + row.version
            );
          }
          legacySkipped.push(row.version);
        }
        if (unrecognizedLedgerRows.length) {
          throw new Error(
            'Unreconciled migration ledger entries block all migrations: ' +
            unrecognizedLedgerRows.join(', ')
          );
        }

        for (const filename of files) {
          const version = filename.replace(/\.sql$/i, '');
          const sql = fsApi.readFileSync(path.join(migrationsDir, filename), 'utf8');
          const checksum = assertApprovedMigrationChecksum(filename, sql, approvedMigrationChecksums);
          const existing = await client.query(
            'SELECT version, checksum FROM schema_migrations WHERE version = $1',
            [version]
          );

          if (existing.rowCount > 0) {
            const recorded = existing.rows[0].checksum;
            if (recorded === null) {
              legacyChecksumRows.push(version);
              throw new Error(
                'Legacy migration has no recorded checksum and requires schema reconciliation before continuing: ' +
                version
              );
            } else if (typeof recorded !== 'string' || recorded !== checksum) {
              throw new Error('Migration checksum mismatch for ' + version + ': database ledger differs from reviewed SQL');
            }
            skipped.push(version);
            continue;
          }

          const body = extractMigrationBody(sql, filename);
          try {
            await client.query('BEGIN');
            await client.query(body);
            await client.query(
              'UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL',
              [version, checksum]
            );
            await client.query(
              'INSERT INTO schema_migrations(version, description, checksum) ' +
              'VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING',
              [version, 'Applied migration file ' + filename, checksum]
            );
            const recorded = await client.query(
              'SELECT checksum FROM schema_migrations WHERE version = $1',
              [version]
            );
            if (recorded.rowCount !== 1 || recorded.rows[0].checksum !== checksum) {
              throw new Error('Migration ledger checksum was not committed consistently for ' + version);
            }
            await client.query('COMMIT');
            applied.push(version);
            logger.log('Migration applied: ' + version);
          } catch (error) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw new Error('Migration ' + version + ' failed: ' + error.message, { cause: error });
          }
        }

        return { applied, skipped, legacySkipped, legacyChecksumRows };
      } finally {
        if (lockAcquired) {
          try {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_KEY_1, LOCK_KEY_2]);
          } catch (error) {
            logger.error('Could not release migration advisory lock:', error.message);
          }
        }
        client.release();
      }
    }
  };
}

function parseDatabaseTarget(value, name) {
  if (!value) throw new Error(name + ' is required. Refusing migration.');
  let url;
  try { url = new URL(value); }
  catch { throw new Error(name + ' is invalid. Refusing migration.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(name + ' must use PostgreSQL. Refusing migration.');
  }
  return {
    host: url.hostname.toLowerCase(),
    database: url.pathname.replace(/^\//, ''),
    username: decodeURIComponent(url.username)
  };
}

function validateMigrationTargets(env = process.env) {
  const app = parseDatabaseTarget(env.STAGING_DATABASE_URL, 'STAGING_DATABASE_URL');
  const owner = parseDatabaseTarget(env.STAGING_OWNER_DATABASE_URL, 'STAGING_OWNER_DATABASE_URL');
  const production = parseDatabaseTarget(env.DATABASE_URL, 'DATABASE_URL');

  if (app.host !== owner.host || app.database !== owner.database) {
    throw new Error('Staging application and owner connections must target the same endpoint and database.');
  }
  if (owner.username !== 'neondb_owner') {
    throw new Error('Staging migration connection must use neondb_owner.');
  }
  if (app.host === production.host && app.database === production.database) {
    throw new Error('Staging target matches DATABASE_URL. Refusing migration.');
  }
  return { stagingOwnerUrl: env.STAGING_OWNER_DATABASE_URL };
}

function createMigrationPoolOptions(env = process.env) {
  const { stagingOwnerUrl } = validateMigrationTargets(env);
  return {
    connectionString: stripPostgresSslConnectionStringOptions(stagingOwnerUrl),
    ssl: getPostgresSslConfig(env),
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  };
}

async function main() {
  const { Pool } = require('pg');
  const pool = new Pool(createMigrationPoolOptions());
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS role');
    if (identity.rows[0]?.db !== 'neondb' || identity.rows[0]?.role !== 'neondb_owner') {
      throw new Error('Refusing migration: expected neondb and neondb_owner.');
    }
    console.log('Verified staging database and owner role.');
    const result = await createMigrationRunner({ pool }).run();
    console.log('Database migrations complete:', JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('DATABASE MIGRATION FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  LEGACY_LEDGER_SCHEMA_CHECKS,
  assertApprovedMigrationChecksum,
  createMigrationPoolOptions,
  createMigrationRunner,
  extractMigrationBody,
  getMigrationChecksum,
  listMigrationFiles,
  validateMigrationTargets
};
