// "Team Member" picker on time entry forms: who the time is logged for. Shown only to roles that
// log time for their team (useTimeLogMembers); the server enforces the same rule.
import type { CSSProperties } from "react";
import type { TimeLogMember } from "./shared";

export function TeamMemberSelect(props: {
  id: string;
  value: string;
  onChange: (id: string) => void;
  members: TimeLogMember[];
  currentUserId: string;
  /** Name for a value not in `members` (an entry of a member who has since left). */
  fallbackName?: string;
  style?: CSSProperties;
}) {
  const { id, value, onChange, members, currentUserId, fallbackName, style } = props;
  return (
    <div className="field" style={style}>
      <label htmlFor={id}>Team Member</label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {value && !members.some((m) => m.id === value) ? (
          <option value={value}>{fallbackName || "Team member"}</option>
        ) : null}
        {members.map((m) => (
          <option key={m.id} value={m.id}>
            {m.id === currentUserId ? `${m.name} (you)` : m.name}
          </option>
        ))}
      </select>
    </div>
  );
}
