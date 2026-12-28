import { randomBytes, scryptSync } from "node:crypto";
import { stdin, stdout } from "node:process";

if (!stdin.isTTY) {
  console.error("Run this command in an interactive terminal so the password is not supplied as a command argument.");
  process.exitCode = 1;
} else {
  function readPassword() {
    return new Promise((resolve, reject) => {
      const chars = [];
      stdin.setEncoding("utf8");
      const restoreTerminal = () => {
        stdin.off("data", onData);
        stdin.setRawMode(false);
        stdin.pause();
      };
      const onData = (chunk) => {
        for (const char of chunk) {
          if (char === "\u0003") {
            restoreTerminal();
            stdout.write("\n");
            reject(new Error("Password setup cancelled."));
            return;
          }
          if (char === "\r" || char === "\n") {
            restoreTerminal();
            stdout.write("\n");
            resolve(chars.join(""));
            return;
          }
          if (char === "\u007f" || char === "\b") {
            chars.pop();
          } else if (char >= " " && chars.length < 256) {
            chars.push(char);
          }
        }
      };
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
      stdout.write("New manager password (minimum 14 characters): ");
    });
  }

  try {
    const password = await readPassword();
    if (password.length < 14 || password.length > 256) {
      throw new Error("Choose a password between 14 and 256 characters.");
    }
    const salt = randomBytes(16);
    const digest = scryptSync(password, salt, 64);
    stdout.write(`Manager password hash for .env:\nscrypt$${salt.toString("hex")}$${digest.toString("hex")}\n`);
  } finally {
    stdin.pause();
  }
}
