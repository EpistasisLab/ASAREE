"""Keep refresh work inside the published experiment version's pinned design.

COALESCE previously treated a publication pinned to no design as if its design
were missing, substituting the current draft design and creating invalid work.
Only derived refresh/cache records are repaired; publications and runs stay intact.
"""
from importlib import import_module

from alembic import op

revision = 'f23b45c67d89'
down_revision = 'e12a34b56c78'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
    CREATE OR REPLACE FUNCTION asaree_dirty_results(p uuid, v uuid, d uuid) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE k text; actual_design uuid; versioned boolean; seen text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM protocols WHERE id=p AND experiment_id IS NOT NULL) THEN RETURN; END IF;
      SELECT design_revision_id,
        experiment_snapshot IS NOT NULL AND experiment_snapshot <> 'null'::jsonb INTO actual_design, versioned
        FROM protocol_revisions WHERE id=v AND protocol_id=p;
      IF v IS NOT NULL AND NOT FOUND THEN RETURN; END IF;
      IF COALESCE(versioned, false) THEN
        IF d IS NOT NULL AND d IS DISTINCT FROM actual_design THEN RETURN; END IF;
      ELSE
        SELECT COALESCE(d, actual_design,
          (SELECT id FROM experiment_design_revisions
           WHERE experiment_id=(SELECT experiment_id FROM protocols WHERE id=p)
           AND superseded_at IS NULL)) INTO actual_design;
      END IF;
      k := p::text || ':' || COALESCE(v::text, 'legacy') || ':' || COALESCE(actual_design::text, 'none');
      seen := 'asaree_dirty.s' || md5(k);
      IF current_setting(seen, true) = '1' THEN RETURN; END IF;
      INSERT INTO result_refreshes(scope_key, protocol_id, protocol_revision_id, design_revision_id)
        VALUES(k,p,v,actual_design)
        ON CONFLICT(scope_key) DO UPDATE SET generation=result_refreshes.generation+1, updated_at=now();
      PERFORM set_config(seen, '1', true);
    END $$;
    """)
    # Queue the canonical scope before discarding old invalid cache/outbox rows.
    op.execute("""
    SELECT asaree_dirty_results(r.protocol_id, r.protocol_revision_id, NULL)
      FROM result_refreshes r JOIN protocol_revisions v ON v.id=r.protocol_revision_id
      WHERE v.experiment_snapshot IS NOT NULL AND v.experiment_snapshot <> 'null'::jsonb
      AND r.design_revision_id IS DISTINCT FROM v.design_revision_id
    """)
    op.execute("""
    DELETE FROM result_refreshes r USING protocol_revisions v
      WHERE v.id=r.protocol_revision_id AND v.experiment_snapshot IS NOT NULL
      AND v.experiment_snapshot <> 'null'::jsonb
      AND r.design_revision_id IS DISTINCT FROM v.design_revision_id
    """)


def downgrade() -> None:
    import_module('asaree.migrations.versions.718293a4b5c6_dedupe_result_refresh_marks').upgrade()
