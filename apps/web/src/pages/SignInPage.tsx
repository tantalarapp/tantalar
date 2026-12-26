import { useState } from "react";
import { Button, Center, Checkbox, Paper, PasswordInput, Stack, TextInput, Title } from "@mantine/core";
import { api } from "../api";
import { BrandLogo } from "../components/BrandLogo";

export function SignInPage({ onSignedIn }: { onSignedIn: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <Center mih="100vh" p="md">
      <Paper shadow="sm" radius="md" p="xl" w={380} maw="100%">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            api
              .login(username, password, rememberMe)
              .then(() => onSignedIn())
              .catch((err: Error) => setError(err.message))
              .finally(() => setBusy(false));
          }}
        >
          <Stack gap="sm">
            <BrandLogo />
            <Title order={3}>Sign in</Title>
            <TextInput
              label="Username"
              name="username"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.currentTarget.value)}
            />
            <PasswordInput
              label="Password"
              name="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.currentTarget.value)}
            />
            <Checkbox
              label="Remember me"
              name="rememberMe"
              mt={4}
              vars={() => ({
                root: {
                  "--checkbox-color": "var(--tantalar-color-primary, var(--mantine-primary-color-filled))",
                  "--checkbox-icon-color": "var(--tantalar-color-primary-contrast, #ffffff)",
                },
              })}
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.currentTarget.checked)}
            />
            {error ? (
              <div role="alert" style={{ color: "var(--tantalar-color-danger, var(--mantine-color-red-6))" }}>
                {error}
              </div>
            ) : null}
            <Button type="submit" mt={4} loading={busy}>
              Sign in
            </Button>
          </Stack>
        </form>
      </Paper>
    </Center>
  );
}
