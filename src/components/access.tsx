import { Button } from "@/components/ui/button";
import styles from "./access.module.css";
import { ProductPreview } from "./product-preview";

export function SignOut({ next }: { next?: string }) {
  return (
    <form action="/auth/signout" method="post">
      {next && <input type="hidden" name="next" value={next} />}
      <Button type="submit" variant="ghost" size="sm">
        Sign out
      </Button>
    </form>
  );
}

/** Split-screen frame for every signed-out and pre-workspace page. */
export function AccessCard({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow?: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <main className={styles.shell}>
      <div className={styles.side}>
        <div className={styles.column}>
          <header className={styles.header}>
            {eyebrow && <div className="mb-4 flex justify-center">{eyebrow}</div>}
            <h1 className={styles.title}>{title}</h1>
            <p className={styles.description}>{description}</p>
          </header>
          <div className={styles.body}>{children}</div>
        </div>
      </div>
      <ProductPreview />
    </main>
  );
}

/** Placeholder while an access page checks the session. */
export function AccessStatus({ children }: { children: React.ReactNode }) {
  return (
    <main className={styles.status}>
      <p role="status">{children}</p>
    </main>
  );
}
