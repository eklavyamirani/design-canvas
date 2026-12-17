-- Claude's connector (src/mcp.ts) lists the boards a person started.
create index rooms_created_by on rooms (created_by, updated_at desc);
