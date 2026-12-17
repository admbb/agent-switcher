use anyhow::{ensure, Result};
use windows_sys::Win32::Security::Credentials::*;

fn target(key: &str) -> Vec<u16> {
    format!("Agent Switcher/OAuth/{key}\0").encode_utf16().collect()
}

pub fn load(key: &str) -> Result<Option<(String, String)>> {
    let mut raw = std::ptr::null_mut();
    // CredReadW owns the returned allocation until CredFree. Deserialize to owned strings first.
    unsafe {
        if CredReadW(target(key).as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) == 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(1168) { return Ok(None); }
            return Err(err.into());
        }
        let c = &*raw;
        let result = if c.CredentialBlob.is_null() || c.CredentialBlobSize == 0 {
            Err(anyhow::anyhow!("Windows 凭据为空"))
        } else {
            serde_json::from_slice(std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize))
                .map(Some).map_err(|_| anyhow::anyhow!("Windows 凭据格式错误"))
        };
        CredFree(raw.cast());
        result
    }
}

pub fn save(key: &str, id: &str, secret: &str) -> Result<()> {
    let pair = (id.trim(), secret.trim());
    ensure!(!pair.0.is_empty() && !pair.1.is_empty(), "请完整填写 Client ID 和 Client Secret");
    let mut blob = serde_json::to_vec(&pair)?;
    ensure!(blob.len() <= 2560, "凭据过长");
    let mut name = target(key);
    let cred = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    // Both buffers remain alive for the synchronous call.
    if unsafe { CredWriteW(&cred, 0) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

pub fn clear(key: &str) -> Result<()> {
    if unsafe { CredDeleteW(target(key).as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(1168) { return Err(err.into()); }
    }
    Ok(())
}

#[test]
fn isolated_windows_credential_roundtrip() {
    let key = uuid::Uuid::new_v4().to_string();
    assert!(save(&key, "id", " ").is_err());
    save(&key, " id ", "dummy").unwrap();
    let value = load(&key);
    clear(&key).unwrap();
    assert_eq!(value.unwrap(), Some(("id".into(), "dummy".into())));
    assert!(load(&key).unwrap().is_none());
}
