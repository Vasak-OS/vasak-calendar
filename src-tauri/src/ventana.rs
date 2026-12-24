//! Que la ventana se vea, pase lo que pase.
//!
//! La ventana nace oculta —`"visible": false` en `tauri.conf.json`— y la muestra
//! el frontend cuando ya tiene los textos traducidos y los colores del tema. Es
//! la única manera de que el primer dibujo no salga mal: el motor pinta el
//! documento antes de que ningún JavaScript haya corrido, así que una ventana
//! visible desde el principio enseña sí o sí las claves de traducción crudas y
//! el tema claro. Ver `src/main.ts`.
//!
//! Lo que eso compra en un arranque normal lo paga en el anormal: ata la única
//! ventana del programa a que el JavaScript llegue a ejecutarse. Y hay maneras
//! de que no llegue —un error al cargar el paquete, un recurso que la política
//! de contenido bloquea, una excepción antes de montar—, y en todas ellas el
//! resultado sería una aplicación que arranca, no muestra nada y no dice por
//! qué. Este módulo es la red debajo de eso.

use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime};

/// Cuánto se le da al frontend antes de mostrar la ventana por las malas.
///
/// Más largo que el plazo del frontend a propósito: esto no es un camino
/// alternativo, es la red. Mientras el frontend pueda hacerlo él, hay que
/// dejarlo — porque él sabe *cuándo* la ventana está lista y esto sólo sabe
/// contar.
///
/// Y el margen tiene que cubrir el arranque **entero**, no sólo las dos lecturas
/// que mide el plazo del frontend: este reloj empieza en el `setup`, o sea antes
/// de que el motor cargue nada, y entre que vence aquel plazo y se llama a
/// `show()` todavía están el montaje de la interfaz y el viaje del `show()`
/// mismo. Con cinco segundos contra tres, un arranque lento de verdad podía
/// hacer que esta red mostrara la ventana justo mientras la interfaz se montaba
/// —que es el destello que todo esto viene a sacar—. Con quince no hay caso: en
/// la compilación de depuración el arranque completo mide 0,65 s.
const PLAZO_MS: u64 = 15_000;

/// La etiqueta de la única ventana. Es la que Tauri le pone a una ventana
/// declarada sin `label`, y la misma que nombra `capabilities/default.json`.
const VENTANA: &str = "main";

/// Cómo nombra el compositor a esta ventana: el pedido al escritorio lleva este
/// identificador para que sepa a qué ventana traer al frente.
const APP_ID: &str = "vasak-calendar";

/// Muestra la ventana si el frontend no llegó a pedirlo.
pub fn mostrar_aunque_el_frontend_falle<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(PLAZO_MS));

        let Some(ventana) = app.get_webview_window(VENTANA) else {
            // La ventana ya no está: o se cerró, o alguien le cambió la
            // etiqueta. En los dos casos no hay nada que mostrar.
            return;
        };

        // Ante la duda, no se hace nada: `is_visible` falla cuando la ventana se
        // está cerrando, y traerla de vuelta ahí sería peor que el problema que
        // esto arregla.
        if ventana.is_visible().unwrap_or(true) {
            return;
        }

        eprintln!(
            "[ventana] el frontend no la mostró en {PLAZO_MS} ms; se muestra igual. \
             Es muy probable que haya fallado al arrancar: mirar el diario."
        );
        // Si hasta esto falla no queda nada más que intentar, así que por lo menos
        // que el motivo esté escrito: lo que se ve es una aplicación sin ventana.
        if let Err(error) = ventana.show() {
            eprintln!("[ventana] no se pudo mostrar ni por las malas: {error}");
        }
    });
}

/// Trae al frente la ventana que ya existe.
///
/// La llama el plugin de instancia única cuando alguien abre el calendario por
/// segunda vez: en vez de un proceso más con su propia ventana —otro WebKit de
/// ~150 MB con una segunda copia del mismo mes al lado—, se levanta el que ya
/// estaba. Es también lo que hace que el botón «Abrir» del aviso de calendario
/// nuevo que muestra `vasak-accounts-sync` sirva: sin esto, cada aviso atendido
/// dejaría una ventana más en el escritorio.
///
/// Los tres pasos locales hacen falta y no son el mismo: la ventana puede estar
/// **oculta** (nace así, ver arriba), **minimizada**, o simplemente detrás. Con
/// `show()` solo, una minimizada sigue minimizada.
pub fn traer_al_frente<R: Runtime>(app: &AppHandle<R>) {
    let Some(ventana) = app.get_webview_window(VENTANA) else {
        // No hay ventana que traer. Pasa si se cerró; no hay nada que hacer, y
        // desde luego no abrir una nueva sin que nadie la haya pedido.
        return;
    };

    // Cada uno por separado, y ninguno frena al siguiente: que no se pueda
    // desminimizar no es motivo para no intentar mostrarla. `set_focus` se
    // llama igual aunque en Wayland no alcance (ver `pedir_al_frente`): en
    // otros compositores sí funciona y no cuesta nada.
    if let Err(error) = ventana.unminimize() {
        eprintln!("[ventana] no se pudo desminimizar: {error}");
    }
    if let Err(error) = ventana.show() {
        eprintln!("[ventana] no se pudo mostrar: {error}");
    }
    if let Err(error) = ventana.set_focus() {
        eprintln!("[ventana] no se pudo enfocar: {error}");
    }

    // Lo que hace el trabajo de verdad en Wayland: el pedido al escritorio.
    tauri::async_runtime::spawn(pedir_al_frente());
}

/// Le pide al escritorio que traiga esta ventana al frente.
///
/// En Wayland una aplicación **no puede** traerse sola al frente: es a
/// propósito, para que ninguna te robe el foco. `set_focus()` termina en un
/// `present()` de GTK que el compositor ignora sin un token de activación, y una
/// segunda invocación lanzada desde una terminal no tiene ninguno que pasar.
///
/// El único que puede es el compositor, y de todo el escritorio el único que le
/// habla es vasak-desktop. Así que se le pide a él, por `PresentApp`. Es el mismo
/// mensaje que usan `vasak-settings` y `vasak-text`.
///
/// Va **sin esperar respuesta**: ese servicio no contesta ninguno de sus
/// métodos, y una llamada normal se quedaría colgada hasta que venciera el plazo
/// de D-Bus. Si el escritorio no está corriendo, no pasa nada: la ventana ya se
/// mostró, sólo que puede quedar detrás.
async fn pedir_al_frente() {
    let conexion = match zbus::Connection::session().await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[ventana] sin bus de sesión para pedir el frente: {e}");
            return;
        }
    };

    match present_app_message() {
        Ok(mensaje) => {
            if let Err(e) = conexion.send(&mensaje).await {
                eprintln!("[ventana] no se pudo pedir traer la ventana al frente: {e}");
            }
        }
        Err(e) => eprintln!("[ventana] no se pudo armar el pedido de traer al frente: {e}"),
    }
}

/// El pedido `PresentApp` al escritorio, sin mandarlo: separado para poder probar
/// que va sin esperar respuesta y sin arrancar el escritorio.
fn present_app_message() -> zbus::Result<zbus::message::Message> {
    zbus::message::Message::method_call("/org/vasak/os/Desktop", "PresentApp")
        .and_then(|b| b.destination("org.vasak.os.Desktop"))
        .and_then(|b| b.interface("org.vasak.os.Desktop"))
        .and_then(|b| b.with_flags(zbus::message::Flags::NoReplyExpected))
        // Y sin arrancar el escritorio si no está: abrir el calendario no tiene
        // por qué encenderlo. `NoReplyExpected` no evita esa activación, hace
        // falta decirlo aparte.
        .and_then(|b| b.with_flags(zbus::message::Flags::NoAutoStart))
        .and_then(|b| b.build(&(APP_ID,)))
}

#[cfg(test)]
mod tests {
    //! El arreglo son tres piezas en tres archivos distintos y ninguna sirve
    //! sola: la ventana oculta en la configuración, el permiso para mostrarla en
    //! las capacidades, y la llamada del frontend. Si se cae cualquiera de las
    //! dos primeras, no falla nada al compilar — la aplicación simplemente
    //! vuelve a destellar, o peor, no abre nunca. Esto las ata.

    use serde_json::Value;
    use zbus::message::Flags;

    use super::{present_app_message, APP_ID};

    fn json(texto: &str) -> Value {
        serde_json::from_str(texto).expect("el archivo tiene que ser JSON válido")
    }

    #[test]
    fn la_ventana_nace_oculta() {
        // Si alguien saca esto, la aplicación vuelve a mostrar las claves crudas
        // y el tema claro durante el arranque, que es justo lo que se arregló.
        let conf = json(include_str!("../tauri.conf.json"));
        let ventanas = conf["app"]["windows"]
            .as_array()
            .expect("tiene que haber ventanas declaradas");
        assert_eq!(ventanas.len(), 1, "el módulo asume una sola ventana");
        assert_eq!(
            ventanas[0]["visible"],
            Value::Bool(false),
            "la ventana tiene que nacer oculta: la muestra el frontend cuando está lista"
        );
    }

    #[test]
    fn el_frontend_tiene_permiso_para_mostrarla() {
        // Sin este permiso la llamada de `main.ts` es rechazada, y entonces la
        // ventana sólo aparece cuando vence el plazo de este módulo: cinco
        // segundos de nada después de abrir la aplicación. `core:window:default`
        // **no** lo trae, por eso va escrito.
        let capacidades = json(include_str!("../capabilities/default.json"));
        let permisos = capacidades["permissions"]
            .as_array()
            .expect("tiene que haber permisos");
        assert!(
            permisos.iter().any(|p| p == "core:window:allow-show"),
            "falta «core:window:allow-show»: {permisos:?}"
        );
        let ventanas = capacidades["windows"]
            .as_array()
            .expect("tiene que haber ventanas");
        assert!(
            ventanas.iter().any(|v| v == super::VENTANA),
            "la capacidad tiene que cubrir la ventana «{}»: {ventanas:?}",
            super::VENTANA
        );
    }

    #[test]
    fn la_red_espera_mas_que_el_frontend() {
        // El plazo del frontend está en `src/main.ts` (PLAZO_ARRANQUE_MS). Si
        // esta red se disparara antes, el frontend nunca llegaría a mostrar la
        // ventana él mismo y se vería siempre el arranque a medio hacer.
        let main_ts = include_str!("../../src/main.ts");
        let plazo_frontend: u64 = main_ts
            .lines()
            .find_map(|l| l.strip_prefix("const PLAZO_ARRANQUE_MS = "))
            .and_then(|v| v.trim_end_matches(';').trim().parse().ok())
            .expect("no se encontró PLAZO_ARRANQUE_MS en src/main.ts");
        // Con margen, y no apenas más: entre que vence el plazo del frontend y
        // la ventana se muestra están el montaje de la interfaz y la llamada a
        // `show()`, que este reloj no mide porque arranca en el `setup`.
        let margen = super::PLAZO_MS.saturating_sub(plazo_frontend);
        assert!(
            margen >= plazo_frontend,
            "la red ({}) tiene que dejarle al montaje al menos tanto como al \
             backend ({plazo_frontend} ms), y le deja {margen}",
            super::PLAZO_MS
        );
    }

    #[test]
    fn la_segunda_invocacion_trae_al_frente_en_vez_de_abrir_otra_ventana() {
        // Si se saca el plugin, compila igual y cada «abrir» deja un proceso y
        // una ventana más. Esto ata el registro del plugin con la llamada que
        // levanta la ventana que ya existe.
        let lib = include_str!("lib.rs");
        assert!(
            lib.contains("tauri_plugin_single_instance::init"),
            "lib.rs tiene que registrar el plugin de instancia única"
        );
        assert!(
            lib.contains("ventana::traer_al_frente"),
            "la segunda invocación tiene que traer al frente la ventana existente"
        );
    }

    #[test]
    fn el_pedido_al_frente_va_al_escritorio_sin_respuesta_ni_arranque() {
        let mensaje = present_app_message().expect("el pedido se arma");
        let cabecera = mensaje.header();
        assert_eq!(
            cabecera.destination().map(|d| d.as_str()),
            Some("org.vasak.os.Desktop")
        );
        assert_eq!(
            cabecera.interface().map(|i| i.as_str()),
            Some("org.vasak.os.Desktop")
        );
        assert_eq!(cabecera.member().map(|m| m.as_str()), Some("PresentApp"));
        assert_eq!(
            cabecera.path().map(|p| p.as_str()),
            Some("/org/vasak/os/Desktop")
        );
        let banderas = cabecera.primary().flags();
        assert!(banderas.contains(Flags::NoReplyExpected));
        assert!(banderas.contains(Flags::NoAutoStart));
        let (id,): (String,) = mensaje.body().deserialize().expect("cuerpo (s)");
        assert_eq!(id, APP_ID);
        assert_eq!(id, "vasak-calendar");
    }
}
