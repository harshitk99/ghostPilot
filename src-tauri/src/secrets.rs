//! API keys in Windows Credential Manager via `keyring`. Values are never logged.

use keyring::{Entry, Error};

const SERVICE: &str = "com.ghostpilot.app";
const PROVIDERS: [&str; 5] = ["deepgram", "groq", "google", "anthropic", "openai"];

fn entry(provider: &str) -> Result<Entry, String> {
    if !PROVIDERS.contains(&provider) {
        return Err(format!("unknown provider: {provider}"));
    }
    Entry::new(SERVICE, provider).map_err(|e| e.to_string())
}

pub fn set(provider: &str, value: &str) -> Result<(), String> {
    entry(provider)?.set_password(value).map_err(|e| e.to_string())
}

pub fn get(provider: &str) -> Result<Option<String>, String> {
    match entry(provider)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn delete(provider: &str) -> Result<(), String> {
    match entry(provider)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_unknown_provider() {
        assert!(super::get("mistral").is_err());
    }
}
