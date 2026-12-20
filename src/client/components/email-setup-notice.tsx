// Inviting someone who already has a login (#290): accepting needs a confirmed sign-in email, and
// the confirmation link is sent with this business's email settings.
import { Link } from "@tanstack/react-router";

export function EmailSetupNeededNotice({ name }: { name: string }) {
  return (
    <p role="alert" className="card pad" style={{ fontSize: 13 }}>
      {name} already has a login. To accept, they confirm their email address with a link this
      business emails them, so inviting someone who already has a login needs email set up first.{" "}
      <Link to="/settings/$section" params={{ section: "emails" }}>
        Set up email in Settings → Email
      </Link>
      .
    </p>
  );
}
