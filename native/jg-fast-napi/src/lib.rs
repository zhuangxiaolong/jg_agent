#[path = "../../jg-fast-tools/src/p2_tokenizer.rs"]
mod p2_tokenizer;

use std::ffi::{c_char, c_void, CString};
use std::ptr;
use std::sync::OnceLock;

type NapiEnv = *mut c_void;
type NapiValue = *mut c_void;
type NapiCallbackInfo = *mut c_void;
type NapiStatus = i32;
type NapiCallback = extern "C" fn(NapiEnv, NapiCallbackInfo) -> NapiValue;

const NAPI_OK: NapiStatus = 0;

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
    fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const c_char) -> *mut c_void;
}

struct NapiTable {
    create_function: extern "C" fn(NapiEnv, *const c_char, usize, NapiCallback, *mut c_void, *mut NapiValue) -> NapiStatus,
    set_named_property: extern "C" fn(NapiEnv, NapiValue, *const c_char, NapiValue) -> NapiStatus,
    get_cb_info: extern "C" fn(NapiEnv, NapiCallbackInfo, *mut usize, *mut NapiValue, *mut NapiValue, *mut *mut c_void) -> NapiStatus,
    get_value_string_utf8: extern "C" fn(NapiEnv, NapiValue, *mut c_char, usize, *mut usize) -> NapiStatus,
    get_value_uint32: extern "C" fn(NapiEnv, NapiValue, *mut u32) -> NapiStatus,
    create_string_utf8: extern "C" fn(NapiEnv, *const c_char, usize, *mut NapiValue) -> NapiStatus,
    create_array_with_length: extern "C" fn(NapiEnv, usize, *mut NapiValue) -> NapiStatus,
    set_element: extern "C" fn(NapiEnv, NapiValue, u32, NapiValue) -> NapiStatus,
    get_undefined: extern "C" fn(NapiEnv, *mut NapiValue) -> NapiStatus,
}

unsafe impl Send for NapiTable {}
unsafe impl Sync for NapiTable {}

unsafe fn load_sym(module: *mut c_void, name: &str) -> *mut c_void {
    let c_name = CString::new(name).unwrap();
    GetProcAddress(module, c_name.as_ptr())
}

fn napi() -> &'static NapiTable {
    static TABLE: OnceLock<NapiTable> = OnceLock::new();
    TABLE.get_or_init(|| unsafe {
        let host = GetModuleHandleW(ptr::null());
        NapiTable {
            create_function: std::mem::transmute(load_sym(host, "napi_create_function")),
            set_named_property: std::mem::transmute(load_sym(host, "napi_set_named_property")),
            get_cb_info: std::mem::transmute(load_sym(host, "napi_get_cb_info")),
            get_value_string_utf8: std::mem::transmute(load_sym(host, "napi_get_value_string_utf8")),
            get_value_uint32: std::mem::transmute(load_sym(host, "napi_get_value_uint32")),
            create_string_utf8: std::mem::transmute(load_sym(host, "napi_create_string_utf8")),
            create_array_with_length: std::mem::transmute(load_sym(host, "napi_create_array_with_length")),
            set_element: std::mem::transmute(load_sym(host, "napi_set_element")),
            get_undefined: std::mem::transmute(load_sym(host, "napi_get_undefined")),
        }
    })
}

unsafe fn get_undefined(env: NapiEnv) -> NapiValue {
    let mut out = ptr::null_mut();
    (napi().get_undefined)(env, &mut out);
    out
}

unsafe fn read_utf8(env: NapiEnv, val: NapiValue) -> Option<String> {
    let mut needed: usize = 0;
    if (napi().get_value_string_utf8)(env, val, ptr::null_mut(), 0, &mut needed) != NAPI_OK {
        return None;
    }
    let mut buf = vec![0u8; needed + 1];
    let mut copied: usize = 0;
    if (napi().get_value_string_utf8)(env, val, buf.as_mut_ptr() as *mut c_char, buf.len(), &mut copied) != NAPI_OK {
        return None;
    }
    buf.truncate(copied);
    String::from_utf8(buf).ok()
}

unsafe fn read_u32(env: NapiEnv, val: NapiValue) -> Option<u32> {
    let mut out: u32 = 0;
    if (napi().get_value_uint32)(env, val, &mut out) == NAPI_OK {
        Some(out)
    } else {
        None
    }
}

unsafe fn make_string(env: NapiEnv, s: &str) -> NapiValue {
    let mut out = ptr::null_mut();
    (napi().create_string_utf8)(env, s.as_ptr() as *const c_char, s.len(), &mut out);
    out
}

unsafe fn parse_text_and_limit(env: NapiEnv, info: NapiCallbackInfo, default_limit: usize) -> (String, usize) {
    let mut argc: usize = 2;
    let mut argv: [NapiValue; 2] = [ptr::null_mut(); 2];
    (napi().get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    if argc == 0 {
        return (String::new(), default_limit);
    }
    let text = read_utf8(env, argv[0]).unwrap_or_default();
    let limit = if argc >= 2 {
        read_u32(env, argv[1]).map(|v| v as usize).unwrap_or(default_limit)
    } else {
        default_limit
    };
    (text, limit)
}

extern "C" fn fn_version(env: NapiEnv, _info: NapiCallbackInfo) -> NapiValue {
    unsafe { make_string(env, "0.1.0") }
}

extern "C" fn fn_tokenize_for_fts(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    unsafe {
        let (text, max_tokens) = parse_text_and_limit(env, info, 1200);
        let result = p2_tokenizer::tokenize_for_fts(&text, max_tokens);
        make_string(env, &result)
    }
}

extern "C" fn fn_extract_exact_symbols(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    unsafe {
        let (text, max_symbols) = parse_text_and_limit(env, info, 128);
        let result = p2_tokenizer::extract_exact_symbols(&text, max_symbols);
        make_string(env, &result)
    }
}

extern "C" fn fn_build_fts_query(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    unsafe {
        let (query, max_terms) = parse_text_and_limit(env, info, 32);
        let result = p2_tokenizer::build_fts_query(&query, max_terms);
        make_string(env, &result)
    }
}

extern "C" fn fn_context_terms(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    unsafe {
        let (text, _) = parse_text_and_limit(env, info, 120);
        let terms = p2_tokenizer::context_terms(&text);
        let mut arr = ptr::null_mut();
        if (napi().create_array_with_length)(env, terms.len(), &mut arr) != NAPI_OK {
            return get_undefined(env);
        }
        for (i, term) in terms.iter().enumerate() {
            let js_str = make_string(env, term);
            (napi().set_element)(env, arr, i as u32, js_str);
        }
        arr
    }
}

unsafe fn export_fn(env: NapiEnv, exports: NapiValue, name: &str, cb: NapiCallback) {
    let mut f = ptr::null_mut();
    let c_name = CString::new(name).unwrap();
    if (napi().create_function)(env, c_name.as_ptr(), name.len(), cb, ptr::null_mut(), &mut f) == NAPI_OK {
        (napi().set_named_property)(env, exports, c_name.as_ptr(), f);
    }
}

#[no_mangle]
pub extern "C" fn napi_register_module_v1(env: NapiEnv, exports: NapiValue) -> NapiValue {
    unsafe {
        export_fn(env, exports, "version", fn_version);
        export_fn(env, exports, "tokenizeForFts", fn_tokenize_for_fts);
        export_fn(env, exports, "extractExactSymbols", fn_extract_exact_symbols);
        export_fn(env, exports, "buildFtsQuery", fn_build_fts_query);
        export_fn(env, exports, "contextTerms", fn_context_terms);
    }
    exports
}
